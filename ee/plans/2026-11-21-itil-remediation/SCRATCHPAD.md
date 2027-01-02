# SCRATCHPAD — ITIL boards: one set of rules

Working notes for `PRD.md`. Findings are from reading code on `main` at `e776e1f1ee`; nothing here was executed unless it says so.

## Decisions

| # | Decision | Source |
|---|---|---|
| D1 | No SLA assigned to boards that never had one | Natallia, 2026-11-21 |
| D2 | New ITIL boards keep the automatic "ITIL Standard" policy | Natallia, 2026-11-21 |
| D3 | Rule-breaking tickets stay editable; nothing rewrites them silently | Natallia, 2026-11-21 |
| D4 | No new mixed boards; existing ones untouched | Natallia, 2026-11-21 |
| D5 | A direct priority change on an assessed ITIL ticket clears Impact/Urgency; they may be empty | Review, 2026-11-21 |
| D6 | Switching an existing board to ITIL assigns no SLA; the switch summary states the board's SLA | Review, 2026-11-21 |
| D7 | Workflow `tickets.create` and inbound webhook create fall back | Review, 2026-11-21 |
| D8 | Ticket ITIL level is derived from the priority, not stored | Review, 2026-11-21 |
| D9 | Per-board copies of ITIL categories, like non-ITIL boards; priorities stay tenant-wide | Natallia, 2026-11-22 |
| D10 | Cross-board category lists and reports show a standard category once (R9) | Natallia, 2026-11-22 |

Review of the first draft (2026-11-21) found seven gaps, all now in the PRD:
1. Migration order: clearing flags before re-pointing lost the mapping. Now map, copy, re-point, then clear.
2. Flagged categories with no board were not covered.
3. Saved list views hold category ids and the loader drops unknown ones.
4. Cross-board filters and reports would show one entry per board.
5. No reversal path. Now `itil_category_remap` plus `down()`.
6. The type-switch summary did not mention SLA.
7. The priority model had the same mass-assignment hole as categories.

Rejected alternative for D5: writing the matrix-diagonal pair. It stores Impact and Urgency values nobody chose and pollutes reporting on them.

Why per-board categories and not per-board priorities:
- Custom categories and statuses are already board-owned, so per-board ITIL categories make `category.board_id = ticket.board_id` the only rule. The nine `board_id`-only pickers become correct without a query change.
- Priorities have no board column for either family. `sla_policy_targets` is keyed on `priority_id`, one policy spans boards and clients, and the ticket list filter, bulk priority change, RMM/Huntress severity maps, workflow conditions and co-managed SLA mappings treat a priority as one value across boards.

## How it works today

### Data
- `boards.category_type`, `boards.priority_type`: `'custom' | 'itil'`, NULL means custom. Independent columns.
- `priorities`: tenant-wide, `item_type` (`ticket` / `project_task`), `is_from_itil_standard`, `itil_priority_level`. `UNIQUE (tenant, priority_name, item_type)` from migration `20250606174000`.
- `categories`: `board_id`, `parent_category`, `is_from_itil_standard`. No unique constraint beyond the primary key.
- `standard_priorities`, `standard_categories`: global reference rows with `is_itil_standard`.
- `tickets`: `itil_impact`, `itil_urgency`, `itil_priority_level` (migration `20250910120000`, which also added unused columns such as `resolution_code`, `root_cause`, `sla_breach`, `escalation_level`).

### ITIL setup — `packages/tickets/src/services/itilStandardsService.ts`
- `copyItilPrioritiesToTenant` (L23): matches by `priority_name` + `item_type`; flags an existing unflagged row (L61).
- `copyItilCategoriesToTenant` (L82): top-level match by name with no board filter (L106), flags the match (L130), inserts children under it with the new board's id (L161). A second ITIL board gets no rows.
- `handleItilConfiguration` (L190): priorities, then SLA through the injected hook (skipped silently when unset, L210), then categories.
- `cleanupUnusedItilStandards` (L233): runs when no board of that kind is left; deletes unused ITIL priorities and categories, SLA targets, an empty "ITIL Standard" policy (found by name, L441), nulls `boards.default_priority_id`, `inbound_ticket_defaults.priority_id` and `tickets.sla_policy_id`.

### Listing
- Canonical categories: `getTicketCategoriesByBoard`, `packages/tickets/src/actions/ticketCategoryActions.ts:406-416` — ITIL board lists by flag, other boards by `board_id`. Hand-copied in `optimizedTicketActions.ts:696-716` and `server/src/app/api/v1/tickets/categories/route.ts:49-67`.
- Canonical priorities: `getPrioritiesByBoardType`, `packages/reference-data/src/actions/priorityActions.ts:281-290`.
- Client-side family filter re-implemented in `QuickAddTicket`, `TicketInfo`, `BentoHero`, `BoardsSettings`, surveys `TriggerForm`, `TicketImportDialog`, mobile `CreateTicketScreen`.

### Pickers that are wrong (traced)
| Surface | Where | Categories | Priorities |
|---|---|---|---|
| Co-managed ticket edit | `packages/co-managed/src/ticketEditing.ts:176-178,215-219` | `board_id` only | all ticket priorities |
| CSV import | `packages/tickets/src/actions/ticketImportActions.ts:247-251,337-347,586-589`; `lib/ticketImportUtils.ts:361-373,609-632` | grouped by `board_id`; "create new" inserts an unflagged row on an ITIL board | name match across families; fallback first by `order_number`; ITIL-ness taken from the default board, not the row's board |
| REST `/categories/ticket`, tree, search | `server/src/lib/api/services/CategoryService.ts:307,610,707` | `board_id` only | — |
| REST priorities | `server/src/app/api/v1/tickets/priorities/route.ts:28-33`; `PriorityService.ts:24-45` | — | no board filter; `/tickets/priorities` omits the level |
| Inbound email defaults | `packages/integrations/src/components/email/forms/InboundTicketDefaultsForm.tsx:94,202,470`; `ticketFieldOptionsActions.ts:338-342` | `board_id` only | `getAllPriorities('ticket')` unfiltered |
| Workflow designer (two copies) | `ee/server/src/components/workflow-designer/WorkflowActionInputFixedPicker.tsx:441-465,669-691`; `ee/packages/workflows/src/components/automation-hub/WorkflowActionInputFixedPicker.tsx:334-345,452-467` | client filter by `boardId` | no family data sent |
| Huntress settings | `ee/server/src/lib/actions/integrations/huntressActions.ts:486-503,150-153` | client filter by `board_id` | all; severity prefill by name |
| Inbound webhook mapping | `server/src/lib/actions/inboundWebhookLookups.ts:129-173` | `board_id` only | no `item_type`, no board |
| Categories settings | `packages/tickets/src/components/settings/CategoriesSettings.tsx:108,348,379,550` | `getAllCategories` does not select the flag, so the ITIL badge never renders | — |
| Service request editor | `server/src/app/msp/service-requests/actions.ts:173-204` | canonical | custom board gets all ticket priorities |
| Create ticket from asset | `packages/assets/src/components/CreateTicketFromAssetButton.tsx:82,178` | — | all |
| Activities inline priority | `packages/user-activities/src/components/InlinePriorityPicker.tsx:18` | — | all |
| Checklist apply rules | `server/src/components/settings/general/ChecklistTemplatesSettings.tsx:192-574` | client filter by `board_id` | all |
| RMM alert rules | `packages/integrations/src/actions/integrations/rmmAlertRuleActions.ts:339` | — | no `item_type` |
| Mobile ticket detail | `ee/mobile/src/features/ticketDetail/hooks/useTicketPriority.ts:15-18` | — | "same family as the current priority" heuristic |

Templates and recurring: listing is canonical (`useTicketFieldReferenceData.ts:117-125`), but `ticketFieldReferences.ts:206-213` rejects `category.board_id !== fields.board_id` with no ITIL exemption, at save and at every generated occurrence.

### Writers
- Creates funnel into `TicketModel.createTicket` (`shared/models/ticketModel.ts:1193`), some through `createTicketWithSideEffects`. Raw inserts: `shared/rmm/alerts/ticketCreator.ts:123`, `ee/server/src/lib/integrations/huntress/incidents/ticketCreator.ts:71`.
- The model validates subcategory→parent, status→board, location→client. Nothing about board kind or category ownership. `INPUT_DRIVEN_TICKET_COLUMNS` (L492) includes `itil_impact` and `itil_urgency` but not `itil_priority_level`, so no create stores the level.
- Updates have no funnel. Direct writes of priority, board or category:
  - `packages/tickets/src/actions/ticketActions.ts:1761`
  - `packages/tickets/src/actions/optimizedTicketActions.ts:3274`, `:3294`
  - `server/src/lib/api/services/TicketService.ts:2500`
  - `packages/tickets/src/actions/ticketBundleUtils.ts:1477`, `:1577`
  - `packages/user-activities/src/actions/activityStatusActions.ts:423`, `:514`
  - `TicketModel.updateTicket` (`ticketModel.ts:1494`) serves workflow `update_fields` and inbound webhook update only.
- ITIL priority is computed server-side in four places, triggered by the presence of Impact and Urgency, never by the board's kind, and looked up by name: `ticketActions.ts:654-671`, `:1584-1604`, `optimizedTicketActions.ts:3050-3070`, `server/src/lib/service-requests/providers/builtins/ticketOnlyExecutionProvider.ts:293-304`.
- PR #3880 check (`findPriorityBoardTypeProblem`, `findTicketUpdatePriorityBoardTypeProblem`) is applied at `ticketActions.ts:499`, `:673`, `:1611`, `optimizedTicketActions.ts:3084`, `TicketService.ts:1971`, `:2296`, `:2726`, `instantiateTicketTemplate.ts:188`. On update it fires only when the patch changes board or priority — keep that shape (D3).
- Other writers and where they insert or update:
  - Client portal create: `packages/client-portal/src/actions/client-portal-actions/client-tickets.ts:1535`
  - Inbound email: `shared/workflow/actions/emailWorkflowActions.ts:1339`; defaults saved in `packages/integrations/src/actions/email-actions/inboundTicketDefaultsActions.ts:141` (validates status↔board only)
  - CSV import: `ticketImportActions.ts:796` with `skipCategoryValidation: true`
  - Workflow `tickets.create` / `update_fields`: `shared/workflow/runtime/actions/businessOperations/tickets.ts:540`, `:902`
  - Workflow maintenance ticket: `.../assetMaintenance.ts:219`
  - Teams / guest intake / manual telephony: `ee/packages/microsoft-teams/src/lib/teams/actions/teamsActionRegistry.ts:1360` (`resolveDefaultPriorityIdForBoard` L592-634), `.../bot/teamsGuestIntake.ts:277`, `packages/integrations/src/actions/integrations/telephonyActions.ts:1231`
  - Inbound webhooks: `packages/tickets/src/actions/inboundActions.ts:136`, `:229`, `:367`
  - Telephony auto-ticket: `packages/telephony/src/services/autoTicketFromCall.ts:65`
  - Renewal ticket: `shared/billingClients/renewalTicket.ts:126`
  - Data-migration import: `server/src/lib/migrations/appliers/entityAppliers.ts:356`
  - Batch duplicate: `ticketActions.ts:1270`
  - Bulk board move: `ticketActions.ts:2652-2662` (clears category on board change)
- "Default priority for a board" exists five times: `QuickAddTicket.tsx:147-174`, service request editor `:224-238`, `boardActions.ts:446-480`, Teams `:595-636`, import `:586-589`.

### Board lifecycle — `packages/tickets/src/actions/board-actions/boardActions.ts`
- Create: default priority chosen (L446-479), board inserted (L481), ITIL copy (L516), statuses seeded (L525-548). `default_assigned_team_id` is in the schema and sent by the UI but missing from the insert (L481-508). The returned row and `BOARD_CREATED` payload predate the SLA assignment.
- Update on a kind change (L1244-1263): copy or cleanup, no confirmation, no re-homing, default priority untouched. Not reachable from the settings screen (`BoardsSettings.tsx:947-949` passes stored kinds through).
- Delete (L737-1039): default-board, inbound-defaults, sender-route, automation, co-managed and ticket checks; status and reference cleanup; last-ITIL cleanup; step 8c re-points the shared category set (L1029-1039).
- REST `server/src/lib/api/services/BoardService.ts`: create L45-55, update L74-92, delete L108 through `BaseService` hard delete. Reuses only the zod schema.
- Other create paths: `importReferenceData('boards')` (`packages/reference-data/src/actions/referenceDataActions.ts:619-624`), onboarding raw insert (`onboardingActions.ts:940`).
- Schemas accept the two kinds independently: `boardInputSchema.ts:42-43`, `server/src/lib/api/schemas/board.ts:15-16`. UI has one switch for new boards (`BoardsSettings.tsx:1186-1187`, `3103-3121`).
- `display_itil_impact`, `display_itil_urgency`: written at `boardActions.ts:490-491`, REST and dev seed 85; never read to branch on.

### Category actions — `packages/tickets/src/actions/ticketCategoryActions.ts`
- `copyTicketCategoriesToBoard` (L211-250): rejects only a kind mismatch (L219); ITIL→ITIL copies the set with the flag kept.
- `deleteCategory` (L657-691): ITIL and in-use guards, no permission check.
- `updateTicketCategory` (L333-338): mass-assigns `Partial<ITicketCategory>`.
- `deleteReferenceDataItem('categories')` (`referenceDataActions.ts:714-766`): no authorization, no ITIL guard; used by onboarding (`TicketingConfigStep.tsx:1056`).
- REST `deleteTicketCategory` (`CategoryService.ts:564-590`): checks `tickets.category_id` but not `subcategory_id`.

### Where category ids are stored besides tickets
- Board delete step 8c (`boardActions.ts:1029-1039`) moves surviving ITIL categories to another ITIL board, or sets `board_id` to NULL when none is left. So flagged categories without a board exist wherever the last ITIL board was deleted while tickets still used them, and a later ITIL board reuses them through the name match.
- Saved views: `boards.list_view_settings` (migration `20260819120000`, schema `board-actions/boardViewSettingsSchema.ts`) captures ticket filters, including `categoryId`, `categoryIds`, `excludeCategoryIds`. `packages/tickets/src/lib/ticketViewSettings.ts:278-335` drops ids that are not in the known set for the board, silently by design.
- Personal views: `list_views.settings` jsonb, with the default-view pointer and last active board in `user_preferences` (`packages/list-views/src/models/listViewModel.ts`, `packages/tickets/src/lib/boardTabs.ts:29`). All server-side.
- Ticket list URL parameters carry the same three keys (`server/src/app/msp/tickets/page.tsx:127-137`), so shared links hold category ids too.
- CSV import treats a category without a board as `_global` and matches it for any board (`ticketImportActions.ts:339`, `ticketImportUtils.ts:371,623`).
- Priority model: `packages/reference-data/src/models/priority.ts:60` inserts `{ ...priority, tenant }`.

### SLA
- Hook: `registerSlaIntegration` (`packages/msp-composition/src/tickets/registerSlaIntegration.ts`) is called only from `server/src/app/msp/_components/WorkspaceRouteLayout.tsx:9`. `/msp/settings` and `/msp/onboarding` do not use that layout.
- `server/src/lib/initializeApp.ts` already has a register-then-assert pattern (`assert…NotifierRegistered`); use it.
- `packages/sla/src/services/itilSlaService.ts`: policy found by name (L25, L50); an existing policy is returned untouched (L54), so re-created priorities get no targets; board assigned only when it has no policy (L207).
- `ensureSlaParity` in `ee/temporal-workflows/src/db/product-upgrade-operations.ts:557-651` is a second implementation that does top up targets and assigns boards during a product upgrade. Out of scope beyond sharing the constants and the flag.
- Target times exist in `itilSlaService.ts:17`, `product-upgrade-operations.ts:135`, `shared/lib/itil/slaTargets.ts`, and the unused `server/src/lib/utils/itilUtils.ts:127`.
- `shared/services/tickets/ticketSlaStageEvents.ts:71,101` builds `TICKET_SLA_STAGE_*` from `getSlaTarget(itilPriorityLevel)` hours and returns null without a stored level. Because no create stores the level, these events depend on a field that is rarely set. Deriving the level without also moving the events onto the real SLA would switch them on with hard-coded hours — do both in the same group.
- Policy resolution is client, then board, then tenant default, duplicated in `shared/lib/sla/slaPolicyResolver.ts` and `packages/sla/src/services/slaService.ts:814` (LEVERAGE marker already there). A resolved policy with no target for the priority stamps the ticket with no due dates (`slaService.ts:138`). Not changed here.

### Dead code
- `server/src/lib/utils/itilUtils.ts` (348 lines): no importers.
- `packages/tickets/src/lib/itilUtils.server.ts`: no importers; reads the global `standard_priorities`.
- `packages/tickets/src/lib/itilUtils.ts`: `isSlaBreached`, `getEscalationLevel`, `ItilCategories`, `ItilResolutionCodes`, `formatItilCategoryDisplay`, `getItilCategoriesAsTicketCategories` have no users outside the file.
- `ticketFieldOptionsActions.ts`: `getAvailablePriorities`, `getAvailableCategories` unused; stray `console.log('categories', …)` at L187.
- `server/src/lib/models/ticketCategory.tsx`: imported only by `CategoryService.ts:14`, which never uses it.
- `docs/itil/itil-integration.md` lists fields and features that are not implemented.

## Gotchas

- New `shared/lib/**` modules need an entry in `shared/tsup.config.ts` and an export in `shared/package.json`, then `npm run build:shared`.
- `reference-data` must not import `tickets`; co-managed deliberately does not import the tickets package (`ticketEditing.ts:189-191`). The rules module has to live in `shared/`.
- Migrations: `const { tenantDb } = require('./utils/tenantDb.cjs')`, never `@alga-psa/db`. No column references in UPDATE on distributed tables. Unique indexes must include `tenant`.
- Priority name collisions: a tenant priority already named like an ITIL one hits `UNIQUE (tenant, priority_name, item_type)`. Rule: an unused priority is adopted (flagged, level set), an in-use priority is reported with `itilPriorityNameCollision`. "In use" = referenced in the tenant by tickets, another board's `default_priority_id` (the board being set up is excluded), `ticket_templates`, `recurring_ticket_definitions` (column and `overrides`), `recurring_ticket_definition_clients.overrides`, `inbound_ticket_defaults`, `sla_policy_targets`, `co_managed_sla_priority_mappings.msp_priority_id`, `checklist_template_apply_rules` (column and `where` predicate), `board_notification_rules.filter_priority_ids`. All names are checked before any row changes. This narrows the Design Session's "never throw on a standard-set name collision"; human review overrode it.
- Dev seeds: `80_itil_categories.cjs` runs before `85_itil_priorities.cjs` creates the ITIL board, so it stamps the set onto a non-ITIL board.
- The category migration and the lister switch must deploy together.
- `scripts/reports/priority-board-mismatch.sql`: its category sections compare the flag with the board kind; under R2 the check is `category.board_id` vs the ticket's board.
- Existing guard scripts to model on: `scripts/guard-*.mjs`, wired as `guard:*` npm scripts and in `.github/workflows/`.
- Glossary and locale gates fail CI on a single miss; add strings to every locale in the same group.

## Code checks (done 2026-11-22)

| Check | Result |
|---|---|
| Does the production build share one module instance between startup code and server actions? | No, by the repo's own account. `packages/auth/src/lib/emailRegistry.ts:6-12` says Next webpack chunk boundaries create separate module instances for instrumentation and server-action contexts; `packages/tickets/src/lib/ticketListViews.ts:14`, `ticketResponsibility.ts:11` and two authorization registries hold their state on `globalThis` for that reason. The SLA hooks are plain module variables (`itilStandardsService.ts:7`, `ticketActions.ts:164`), `@alga-psa/tickets` is in `transpilePackages` (bundled, `server/next.config.mjs:559`), and `BoardsSettings.tsx` is a client component importing the `'use server'` board actions. So registering at startup is not enough on its own: the hooks move to `globalThis`. Not confirmed by running a production build; the `sla` group has a test for that. |
| Which settings hold a category id without a board? | With a board, so the migration can re-point: Huntress settings (`huntressActions.ts:261-264`, `boardId` + `categoryId`), workflow `tickets.create` inputs (`tickets.ts:426-454`), inbound webhook `handler_config` (`board_id` is a required field, `inboundActions.ts:96`), recurring overrides (board falls back to the template). Without a board: workflow `tickets.update_fields` (`tickets.ts:765`, only a ticket id), checklist apply rules (board is an optional predicate, migration `20261028120000`). Those are handled by translation at write time and by the predicate engine. |
| Does REST block editing ITIL priorities? | There is nothing to block. `server/src/app/api/v1/priorities/route.ts` and `[id]/route.ts` export only `GET`; `PriorityService` overrides only `list` and `getById`. The priority write hole is in the reference-data model and web actions only. |
| Can `ee/temporal-workflows` import from `@alga-psa/shared`? | Yes. It is a dependency (`ee/temporal-workflows/package.json:40`) and already imported in that package. |
| Where do the cross-board category filters load their lists? | MSP ticket list: every category of the tenant, `optimizedTicketActions.ts:2767`, passed un-narrowed to `CategoryPicker` on every tab, including a single board's (`TicketingDashboard.tsx:522,2977`). The picker has no board label and no de-duplication. Client portal: `getTicketCategories()` in `packages/client-portal/src/components/tickets/TicketList.tsx:178`. The filter is applied in `packages/tickets/src/lib/ticketFilterPredicates.ts:82-98` and matches `category_id` or `subcategory_id`. |
| Which reports group tickets by category? | Two REST surfaces only. Ticket stats `tickets_by_category` is keyed by category name (`ApiTicketController.ts:397`), so it already merges same-named categories. Category usage stats group by category id (`CategoryService.ts:789-800`) and stay one row per category. No dashboard or report definition groups by ticket category. |
| Where are personal views and tab filters stored? | On the server: `list_views.settings` jsonb (migration `20260922120000`) and `user_preferences` for the default-view pointer and the last active board (`packages/list-views/src/models/listViewModel.ts`, `boardTabs.ts:29`). No category id is kept in browser storage. Shared links carry them in the URL. |
| Does any flow create a category without a board on purpose? | No. Web create requires a board (`ticketCategoryActions.ts:145,467`); the REST create schema requires `board_id` (`categorySchemas.ts:73`), which makes the `whereNull('board_id')` branches in `CategoryService.ts:414-434` unreachable; onboarding, CSV import and reference-data import all pass a board. Boardless rows come only from board delete step 8c and from migration `20260805090000`, which detached categories of boards that no longer existed. |
| Are the two dead-code candidates really unused? | `server/src/lib/models/ticketCategory.tsx`: its only importer is `CategoryService.ts:14`, which never uses it. Removable with that import. `shared/services/emailService.ts`: used only by `emailServiceContactLookup.integration.test.ts`; it is not a production write path, and it stays. |

What the checks changed in the plan:
- SLA hooks are held on `globalThis`; registering at startup alone would not reach server actions.
- A write that names another ITIL board's standard category is translated to the ticket's board's copy (R2). Without this, a workflow `tickets.update_fields` with a fixed category, and API callers holding the shared id, would be refused on every ITIL board but one after the migration.
- Standard-aware matching sits in the predicate engine (R9), so checklist rules are covered together with list filters and saved views.
- The category filter lists every tenant category on a single board's tab too, so the one-entry-per-standard-category rule applies there as well.
- REST priority guards and the `emailService.ts` removal are dropped from scope.

Still open: a free-form workflow expression comparing a ticket's category to a literal id cannot be found or re-pointed.

## Implementation notes

### Commit group 1 — `core-rules` (done)

Landed: `shared/lib/itil/priorityMatrix.ts`, `shared/lib/tickets/boardFieldRules.ts`, both registered in
`shared/tsup.config.ts` and `shared/package.json`; `packages/tickets/src/lib/itilUtils.ts` now re-exports the
matrix instead of holding a second copy; the PR #3880 helpers in `ticketFieldReferences.ts` delegate;
`ItilStandardsService.copyItilPrioritiesToTenant` matches by family + level; the priority write whitelist in
`packages/reference-data/src/models/priority.ts` and `priorityActions.ts`.

- **`boardDefaultPriority.ts` overlap (asked for by the plan).** `packages/tickets/src/lib/boardDefaultPriority.ts`
  is the *client* rule: it picks from a list already fetched, for the Quick Add and the client portal form. The
  server rule is `defaultPriorityForBoard`/`defaultPriorityForBoardRow` in the shared module. They agree on R7 —
  stored default when its family matches, else the level-3 ITIL priority, else the lowest-order own ticket
  priority — and differ only at the end: the client helper falls back once more to "the first priority in the
  list" so a `<Select>` is never empty, while the server returns `null`, as R7 says ("otherwise none"). The client
  helper is folded into the one filter helper in the `priority-pickers` group; until then it stays as the client
  half and must be changed with the server half. Since the build fix below it lives in
  `shared/lib/tickets/boardPriorityOptions.ts`, with `packages/tickets/src/lib/boardDefaultPriority.ts` left as a
  re-export, so the pickers below `@alga-psa/tickets` in the build graph can reach it.
- **New field problems carry no `messageKey` yet.** `findBoardFieldProblems` reports existence, item-type,
  category-ownership and Impact/Urgency problems as plain English `message`s, the way
  `findTicketFieldReferenceProblems` already reports its own. Only the two family-mismatch messages (which
  already have keys in all ten locales) carry a key. The group that first shows one of the new messages to a
  user adds its key to every locale in that group's commit — adding keys here would put untranslated strings in
  ten locale files that nothing renders.
- **`findTicketUpdatePriorityBoardTypeProblem` keeps its narrow contract.** It now runs the shared patch check,
  which also looks at the category, but filters the result down to the two family-mismatch problems. Widening it
  here would turn a dangling category into a `PriorityBoardTypeError` on paths that report that separately
  (`findTicketFieldReferenceProblems`, `TicketModel`). The category half of the patch check is wired into the
  writers in the `writers-create` and `writers-update` groups.
- **T010 is the existing suite.** `server/src/test/integration/priorityBoardType.integration.test.ts` is
  deliberately unmodified: it is the test that the delegation did not change behaviour.
- **Seeding is now fail-loud.** A tenant priority named like an ITIL one used to be flagged (and silently moved
  into the ITIL family); it now aborts ITIL setup with a message naming the row. That is the PR's intent (R3: the
  flag is set by seeding alone), and it makes `handleItilConfiguration` able to fail — the `board-lifecycle`
  group has to surface it as a field error on board create rather than a server error.
- Not run here: the integration suites. This worktree has no test database (`.env.localtest` points at port
  5472, which is closed; `secrets/` is absent), so `itilBoardFieldRules.integration.test.ts` was written against
  the harness in `itilBoardDeletionCleanup.integration.test.ts` and is first executed by CI. The unit and
  contract tests in the group were run locally.

### Commit group 2 — `email-hotfix` (done)

Landed: the board-filtered priority select, clear-on-board-change and stored-value warning in
`InboundTicketDefaultsForm.tsx`; the mismatch badge in `InboundTicketDefaultsManager.tsx` fed by a new
`priorityMismatchIds` on `getInboundTicketDefaults`; `assertPriorityFitsBoard` on both inbound-defaults
writes; fall-back priority resolution in `createTicketFromEmail`; the four new strings in every locale.

- **`getPrioritiesByBoardType` now delegates to the shared lister.** The plan lists the per-component
  family filters under `priority-pickers`, but the canonical action is what the inbound-defaults form
  has to call, so it moved here. It also now returns the whole priority row (as it did before) — the
  shared lister selects `*` for the list functions and narrow column sets for the checks.
- **Inbound defaults are validated as a whole, not as a patch.** R5 ("only what a change touches")
  is a rule about tickets. A defaults row is a writer configuration: every email it matches is created
  with the priority stored in it, so the effective `(board, priority)` pair is checked on every save,
  including a description-only one (T036). A row saved before the rule existed cannot be saved again
  until its priority is fixed, and the list badges it in the meantime.
- **The form keeps a stored non-fitting priority rather than clearing it**, so the admin can see what
  was configured; a board change the admin makes does clear it. The picker cannot *display* a value it
  does not offer, so T037 proves the value survived by checking the payload of the save instead of the
  select's DOM value.
- **The inbound-defaults authz gate was already there.** `requireInboundTicketDefaultsAdmin` is applied
  to read, write and delete on `main`; the plan's "beside the new authz gate" needed no work.
- **T038–T041 test the rule, not `createTicketFromEmail` end to end.** That function dynamically imports
  `withAdminTransaction`, `TicketModel.createTicketWithRetry`, the workflow publisher and the analytics
  tracker; standing all of that up adds no coverage of the decision under test. The four cases run
  against `resolveTicketPriorityFields` with the real database, and a contract test asserts that
  `createTicketFromEmail` calls it with `policy: 'fallback'` and passes the result to the create — the
  one thing that can silently regress.

### Commit group 3 — `test-harness` (done)

Landed: `server/src/test/integration/fixtures/itilSecondBoardFixture.ts` and
`server/src/test/integration/itilSecondBoardSurfaces.integration.test.ts`.

- **The fixture builds today's shape, not the target shape.** The ITIL category set is stamped on the
  first ITIL board only, because that is what `copyItilCategoriesToTenant` does. The exported
  `expectedItilCategoryOwnership` says which shape is being built, and the `category-schema` /
  `category-rules` commits flip it to `per-board-copies` together with the migration — so the fixture
  and the product change in the same commit. The ITIL priorities and the standard category names are
  read from `standard_priorities` / `standard_categories`, so the fixture follows the product's set.
- **Two things keep the table honest.** `T044` parses the PRD's refuse/fall-back table and the
  SCRATCHPAD's traced-pickers table and requires every surface named there to be claimed by exactly
  one row (38 tokens today); a second check requires the set of groups with expected-fail rows to be
  exactly the set of groups still unimplemented in `features.json`, so flipping a group's flags
  without flipping its surface rows fails here.
- **The two table-versus-plan checks sit outside the database `describe`**, so they run in every lane;
  only the fixture test and the per-surface probes need Postgres.
- **Expected-fail rows are `it.todo`**, which is what makes "no expected-fail rows left" readable in
  the run output: 37 todos today, three covered rows (the shared rules, the inbound-defaults picker
  and the inbound-email writer).

### Fix after the first round's test run

`resolveTicketPriorityFields` fed a stored Impact × Urgency pair back into the matrix on a write that
only moved the priority, so an assessed ITIL ticket snapped back to the old pair's priority and kept
the assessment (T003). The stored pair is now used only when the write supplies part of the
assessment or leaves the priority where it is. D5 holds: a direct priority change clears both;
re-sending the stored priority is not a change and keeps them.

### Commit group 4 — `category-schema` (done)

Landed: `server/migrations/20261122120000_itil_categories_per_board.cjs`, the
`itil_category_remap` entry in both tenant-table metadata snapshots, the dev seed renamed
`80_itil_categories.cjs` → `86_itil_categories.cjs` (after `85_itil_priorities.cjs` creates the ITIL
board) and rewritten to seed per ITIL board with `standard_category_id`, plus
`server/migrations/__tests__/itilCategoriesPerBoardMigration.integration.test.ts` (29 of the group's
tests) and `server/src/test/integration/itilDevSeedCategories.integration.test.ts` (T061).

- **The remap table is a journal, not only a remap** (PRD updated). `down()` has to delete the
  copies the migration inserted, restore the parents it moved and the flags it cleared, and none of
  that is derivable afterwards: an unflagged row is indistinguishable from an ordinary category, and
  an inserted copy from one linked in place. So the table carries a `kind` column with
  `replace` / `insert` / `reparent` / `unflag`, and `replace` rows are exactly the pairs the PRD
  describes — `(tenant, board_id, old_category_id)` still answers "what did this board's X become?".
  A journal row is written only when a mutation happens, which is also what keeps the run idempotent.
- **The flag is written as "has a standard link".** Step 5 is implemented as one reconciliation:
  a row keeps the flag only when it is the chosen copy on an ITIL board, every other row loses it.
  That covers the plan's step 5 and F047 (a flagged row whose name is not a standard one) in one
  pass, and makes a re-run a no-op.
- **One copy per board, so duplicates stay as ordinary categories.** If two rows on the same ITIL
  board map to the same standard row (possible through the old name match), the older one becomes
  the board's copy and the other keeps its id, its board and its tickets without the flag — the
  partial unique index allows only one. References to it are re-pointed to the board's copy.
- **`list_views` is re-pointed only when the view names one board.** `filters.boardId === B`, or a
  single-entry `filters.boardIds`. A view spanning boards is left to R9 matching, as the plan says.
- **Static ids in settings.** Huntress is `rmm_integrations.settings.boardId/categoryId`; a workflow
  `tickets.create` is `config.inputMapping.board_id/category_id` on an `action.call` step, found
  recursively through control blocks, in both `workflow_definitions.draft_definition` and every
  `workflow_definition_versions.definition_json`; an inbound webhook is a quoted JSONata literal in
  `handler_config.field_mapping`, and the quote style is kept.
- **The migration suite runs on a fixture schema** holding only the tables the migration touches
  (the pattern of the other suites in `server/migrations/__tests__/`), with a three-parent
  stand-in standard set so a scenario reads. The bootstrap applies the migration, each test rolls it
  back and drives `up()`/`down()` itself. T061 instead asserts the real set on a bootstrapped
  development database, which also runs the migration against the real schema.

### Commit group 5 — `category-rules` (done)

Landed: `listCategoriesForBoard` and `translateStandardCategoryForBoard` in the shared module;
the three flag-based listers switched to the shared lister; the category half of
`ticketFieldReferences`, co-managed `ticketEditing` and the asset-maintenance workflow action
delegating to `findBoardFieldProblems`; per-board seeding keyed by `standard_category_id` in
`ItilStandardsService.copyItilCategoriesToTenant`; board delete taking its own categories with it;
the locks on a standard row in the web actions, `CategoryService` and the reference-data delete;
the `updateTicketCategory` whitelist and the permission gates; the Standard badge and the
read-only ITIL board in `CategoriesSettings`; CSV import matching per board with no `_global`
fallback and no create on an ITIL board; five new strings in every locale.

- **F053 needed no query change.** The nine `board_id`-only pickers the SCRATCHPAD traced
  (inbound defaults, workflow designer ×2, Huntress, inbound webhook mapping, checklist rules,
  REST list/tree/search, co-managed, onboarding) were *already* asking the right question; what
  was wrong was the data they asked it of. Per-board copies make them correct as they stand, which
  is why the group's diff holds no picker edits. The surface rows prove it rather than a code
  change claiming it.
- **The cross-board category message now names the board.** The shared rule says
  `Category ‘X’ does not belong to board ‘B’` where the two copies said
  `… the selected board`. Two assertions in `recurringTicketActions.integration.test.ts` were
  updated to the new text; the PRD asks the messages to name the value and the board.
- **A boardless category is now a reported problem** (R2), which means the template and schedule
  validator reports it too — it is a dangling reference under the new rule. A ticket that already
  holds one still saves every other field, because the patch check only looks at what a change
  touches (T103).
- **Board delete stopped blocking on another board's ticket.** The old check counted tickets
  holding the board's categories, whatever board the ticket was on. Under R2 that is rule-breaking
  data, not a reason to refuse: the delete keeps those categories without a board (and their
  parents, so the hierarchy still reads) and deletes the rest. D3 — the ticket keeps its value.
- **`cleanupUnusedItilStandards` is priorities only.** Its category half and the two
  `categories*` fields of its result are gone: a board's categories go with the board, so there is
  nothing tenant-wide left to sweep. The last-ITIL-board prompt no longer offers to remove
  categories.
- **The co-managed surface row split in two.** Its category half is covered here; the priority
  list it offers is still both families, so a second row carries that to `priority-pickers`. The
  two plan tokens are split across them, one each, so T044 still sees exactly one claim per token.
- **No `ApiCategoryController` signature change was needed** (the plan asked for it to be noted):
  the guards live inside `CategoryService`, so the controller and the route schemas are untouched.
- **`updateTicketCategory` is now a gated three-field write** (name, display order, parent) and
  `deleteCategory` requires `ticket_settings:delete`; both return the existing
  `permissionError` shape, which is what T093 asserts.
- Run against this slot's database: `itilCategoryBoardRules` 28/28, `itilBoardDeletionCleanup`
  5/5 (its re-point test rewritten as T087), `itilSecondBoardSurfaces` 11 covered + 33 todos,
  `itilBoardFieldRules` 27/27, `inboundTicketDefaultsPriorityBoard` 8/8, plus the two contract
  suites. `npm run test:i18n`'s validator, audit and glossary checks are green.

### Commit group 6 — `category-filters` (done)

Landed: `shared/lib/tickets/standardCategoryFilterOptions.ts` (registered in `shared/tsup.config.ts`
and `shared/package.json`); the standard-aware category match in
`shared/lib/ticketQuery/ticketQuerySchema.ts`; the de-duplicated feed in `optimizedTicketActions`
and the client portal `TicketList`; the alias translation in `validateCapturedFilters`, fed from the
options payload through `TicketingDashboardContainer`.

- **Amendment 1, answered.** A checklist apply rule's category predicate is *not* evaluated through
  `ticketFilterPredicates.ts`. `shared/lib/ticketChecklists/applyTemplates.ts` compiles the rule's
  stored `where` against `createTicketQuerySchema` and selects the fragment against the ticket row;
  the checklist settings screen writes `path: 'category_id'`, while the ticket list's legacy-filter
  codec writes the computed `category` path. The layer both share is the ticket query schema, so R9
  lives there: `category`, `category_id` and `subcategory_id` all match "this row, or any board's
  copy of the same standard category". `category_id` and `subcategory_id` stopped being plain
  columns for exactly that reason, which is why they now carry explicit operator sets and a
  resolver that reproduces the column semantics (including the null comparisons) around the widened
  match. T117 is the test that decides it, and it drives a real ticket row.
- **One SQL shape, four callers.** The match is `?? IN (…) OR EXISTS (SELECT 1 FROM categories
  __cself JOIN categories __ctarget …)`, tenant-correlated on both sides, so the list filter, a
  saved view, a shared link and a checklist rule all widen identically. A category with no standard
  link compiles to the same comparison as before, so nothing changes for the tenant's own
  categories (T108, T118).
- **De-duplication and translation are one function.** `standardCategoryFilterOptions` returns the
  kept rows *and* the aliases it created (dropped id → representative id). Without the aliases the
  saved-view loader would still drop a stored id, because the known universe it validates against
  is the de-duplicated list. The representative is the row with the lowest `(board_id, category_id)`,
  so every representative comes from one board and the parent/child shape survives; a kept child's
  parent is re-pointed anyway, so a partial set cannot orphan one.
- **`categoryAliases` is additive on the options payload.** An older cached payload has no such
  key, which the container reads as "nothing to translate" — the same convention the tag universes
  already use there.
- **F060 needed no code.** `ApiTicketController` already groups `tickets_by_category` by
  `category_name`, so the boards' copies of one standard row collapse into one entry; T116 asserts
  that on real rows instead of assuming it.
- Run against this slot's database: `itilCategoryFilters` 11/11, `itilSecondBoardSurfaces` 14
  covered + 30 todos, `ticketQuerySchema` + `ticketFilterPredicates` 50/50,
  `checklistRulePredicates` 5/5, the portal contract test 2/2.

### Commit group 7 — `impact-urgency` (done)

Landed: `resolveTicketPriorityFieldsOrThrow` and `resolveTicketPriorityPatch` in
`packages/tickets/src/lib/ticketFieldReferences.ts` (with `TicketBoardFieldError`, which
`PriorityBoardTypeError` now extends and `ticketActionErrorFrom` reports); MSP create and both MSP
update functions, the service-request provider, template instantiation (so every recurring
occurrence too) and batch duplicate call them; `itil_priority_level` is no longer accepted or
written, and the level is read from the priority row; the "Not assessed" display in `TicketInfo`,
`BentoHero` and `QuickAddTicket`; four strings in every locale.

- **The four name-pattern lookups are gone, and a test bans the pattern.** The `P{n} -%` lookup is
  replaced by `resolveItilPriorityId`, which finds the priority by `itil_priority_level` (D8). The
  integration fixture names its ITIL priorities `ITIL level n (renamed)`, so a test that passes
  there cannot be passing by name, and `itilImpactUrgencyContract.test.ts` scans every source file
  of the touched packages for the pattern and for a second `calculateItilPriority` caller on the
  server.
- **Where the stage events get their level, and why both halves are in this branch.** The SCRATCHPAD
  gotcha says deriving the level without moving `TICKET_SLA_STAGE_*` onto the ticket's real SLA would
  switch those events on with hard-coded hours. The PRD's commit table puts the derivation in group 7
  and the real-SLA source in group 13, and both ship in this branch — the whole card is one release —
  so the gotcha's "deploy one without the other" case cannot happen. Nothing was reinterpreted; it is
  recorded here because the two groups are written apart.
- **Quick add no longer demands the pair when a prefill carries a priority.** R4 accepts an ITIL
  priority on its own ("Not assessed"), and a duplicate or template prefill can bring one. The form
  required both values, which would have forced a re-prioritisation of such a ticket; it now requires
  the pair only when there is no priority, and still refuses one value without the other.
- **`resolveTicketPriorityPatch` writes a field only when the answer differs from the stored value**
  (or the patch named it). That keeps an unrelated edit's patch untouched — R5/D3, the legacy ticket
  whose pair already mismatches — while still clearing Impact and Urgency when D5 says so.
- **T119–T132 test the rule where it lives.** `addTicket`/`updateTicket` pull in the authorization
  kernel, the event bus and analytics; standing those up adds no coverage of the decision. The
  behaviour runs against this slot's database through the two helpers the actions call, and the
  contract test pins that each named writer calls them, which is the thing that can silently regress.
  `instantiateTicketTemplate.itilPriority.test.ts` is the one path tested end to end, because its
  create seam is already mocked there.
- **Three assertions in other suites had to be reconciled** (all this card's own doing, found by
  running the package's suites): `optimizedTicketActions.tenantScopedAuth` asked for a `priorities`
  read in `updateTicketInTransaction` that moved into the shared module, and its resolver-subquery
  tenant check matched only `FROM … AS __x WHERE __x.tenant = ??` — R9's matcher (group 6) joins a
  second copy of `categories`, which is correlated but not in that shape, so the check became
  per-alias; `optimizedTicketActions.contactAuthor` asked for the removed ITIL-flag category query;
  and the CSV-import fake query builder in `ticketImport.contactCacheRollback` needed `pluck`, which
  the group-5 ITIL-board lookup uses. Two order-dependent flakes in
  `packages/tickets/src/lib/{ticketListViews,nativeTicketDataSource}.test.ts` fail identically with
  and without this group's changes (vitest shuffles within the file and both tests assert "nothing
  has been called yet" against state that lives on `globalThis`); they are not this card's.
- Run against this slot's database: `itilImpactUrgency` 12/12, `itilBoardFieldRules` 27/27,
  `itilSecondBoardSurfaces` 16 covered + 28 todos, `itilImpactUrgencyContract` 9/9, and all 173 test
  files of `packages/tickets/src/{actions,lib,schemas}` (1465 tests).

### Commit group 8 — `writers-create` (done)

Landed: `prepareTicketCreateFields` / `prepareTicketCreateFieldsOrThrow`,
`translateStandardCategoryPairForBoard` and `BoardFieldRuleError` /
`isBoardFieldRuleError` in the shared module; `ValidationOptions.boardFieldPolicy` and
`TicketModel.applyBoardFieldRules` inside `createTicket`; `boardFieldPolicy` on
`createTicketWithSideEffects`; the policy set at every writer R6 names; the per-row check and
board-default fallback in the CSV import; the Teams default-priority resolver replaced by R7;
priority fall-back and the `item_type` filter in the RMM creator; field resolution in the
Huntress creator; the priority check in `assets.create_maintenance_ticket`; the 400 mapping in
REST create and create-from-asset; `server/src/test/integration/itilCreateWriters.integration.test.ts`
(21 cases), `server/src/test/unit/itilCreateWritersContract.test.ts` (12 cases) and the eleven
`writers-create` surface probes.

- **The rule lives in the funnel, with a policy, and defaults to refusing.** F069 asks for "every
  create that reaches it", so the policy cannot be opt-in: `createTicket` applies the rules
  whenever the input names a board, and `boardFieldPolicy` defaults to `refuse`. Each of the nine
  fall-back writers in R6 passes `'fallback'` explicitly, and the contract test asserts both
  halves — a fall-back writer that loses its policy starts dropping tickets, and a refuse writer
  that gains one starts storing values nobody chose.
- **`BoardFieldRuleError` moved to `shared/`, and is recognised by its `code`.** `TicketModel`
  cannot import `packages/tickets`, so the error class the model raises is the shared one and
  `TicketBoardFieldError` now extends it. `ticketActionErrorFrom` and the client portal and REST
  mappers test `isBoardFieldRuleError(error)` instead of `instanceof`: the same reason the SLA
  hooks move to `globalThis` (two bundles, two classes) applies to an error class crossing the
  same boundary.
- **The translation is part of the create rule, not of each caller.**
  `prepareTicketCreateFields` translates a standard category of another board (R2) *before* it
  checks it, on both policies, so an API caller, a workflow with a fixed category and a Huntress
  mapping all keep working on every ITIL board. A category with no standard link cannot be
  translated: refused on a refuse path, dropped on a fall-back one (T154).
- **The CSV import checks per row, in the pre-resolve pass.** Its old fallback priority was the
  tenant's first row by `order_number`, which is the wrong family on an ITIL board; it is now
  `defaultPriorityForBoard` per destination board (R7), memoised. A row whose values do not fit
  is reported and skipped there, so one bad row never rolls back a batch of 25. The step's "pure
  logic, no DB" comment was updated: it now asks the database once per distinct board.
- **Two assertions in other suites are this group's own doing**, both found by running them:
  `inboundWebhooks/ticketInboundActions.test.ts` pinned the create's `{}` validation options and
  now pins `{ boardFieldPolicy: 'fallback' }`; and `ticketCreatedEventCoverage`'s source scan
  allows 800 characters between `TicketModel.createTicket(` and `silentTicketCreation(` in
  `entityAppliers.ts`, so the policy comment there is one line.
- **Where a writer is tested at the funnel seam rather than end to end.** The nine fall-back
  writers reach the same `createTicket` call with the same policy; standing up a workflow runtime,
  a telephony call record or a renewal cycle adds no coverage of the decision under test, so the
  behaviour runs at the seam and the contract test pins each caller's policy. The two writers with
  no funnel — the RMM and Huntress creators — are driven end to end, because for them the seam is
  the thing that could be missing.
- **Not run here:** `checklistRulePredicates.integration.test.ts` and the suites that pin
  `DB_PORT=5472` through `wireLocalTestDbEnv` (`ticketClientPortalAbac`, `ticketListActivitySort`,
  `ticketListAssigneeSort`). The first fails with `sorry, too many clients already` — the shared
  Postgres sits at 190/200 connections from other worktrees — and the others skip every test
  because port 5472 is closed in this worktree. Both are environment limits, not this group's.
  Everything else named above was run against this slot's database (`test_itil_mc15`).

### Commit group 9 — `writers-update` (done)

Landed: `prepareTicketFieldPatch` in the shared module and `prepareTicketFieldPatchOrThrow` in
`packages/tickets`; both MSP update functions, the REST update, `TicketModel.updateTicket`, both
Activities inline priority writes, both bundle sync write sites and the bulk board move routed
through it; `server/src/test/integration/itilUpdateWriters.integration.test.ts` (17 cases),
`server/src/test/unit/itilUpdateWritersContract.test.ts` (8 cases) and the five `writers-update`
surface probes.

- **`resolveTicketPriorityPatch` became `prepareTicketFieldPatchOrThrow`.** Group 7's patch helper
  covered the priority half; F082 asks for one function over the whole field group, so the helper
  was widened rather than joined by a second one with an overlapping contract. The two group-7
  tests that named it (`itilImpactUrgencyContract`, `optimizedTicketActions.tenantScopedAuth`) and
  the group-7 behaviour suite were updated to the new symbol; the signature is unchanged.
- **A board move clears a category the patch did not name; it does not refuse it.** R5 says a
  check looks at what a change touches, and a move does touch the category — but nobody *chose*
  the old board's category for the new board, so refusing would make a move impossible to perform
  without also picking a category. Between two ITIL boards the category survives as the
  destination's copy of the same standard row (F089). A category the patch itself names is
  refused, because that one the caller chose.
- **The bulk move stopped clearing the category itself.** `moveTicketsToBoard` set
  `category_id: null` on every board change; the rule now decides, so an ITIL→ITIL bulk move keeps
  the category by meaning. `ticketActions.moveToBoard.test.ts` asserted the nulls in the patch and
  now asserts the patch the action really sends, with a pointer to the rule and to T166.
- **The bulk move also reported a refusal as a success.** `updateTicketWithCache` *returns* a field
  error rather than throwing, and the move ignored the result, so a refused ticket landed in
  `movedIds`. It now rethrows it, and `ticketBulkFailureMessage` reports an already-formed action
  error as itself instead of the generic fallback — without that, T164's refusals would all read
  "Failed to move ticket".
- **The Activities inline picker clears the assessment, not only checks the family.** Both writes
  now spread the resolved patch (priority, Impact, Urgency) into the UPDATE, so a direct priority
  change on an assessed ITIL ticket clears the pair there exactly as on the ticket form (D5).
- **Bundle sync writes children in groups.** The legacy mirror built one field set for open
  children and one for closed; it now builds one per child (closed children keep their status,
  children on a board of the other priority family keep their priority) and groups the children
  that end up with the same set into one UPDATE. The boundary path writes two groups for the same
  reason. The published `updatedFields` are diffed against the set each child actually received.
- **`findTicketUpdatePriorityBoardTypeProblem` has no production caller left.** The REST update was
  the last one. It stays exported because `priorityBoardType.integration.test.ts` is the suite that
  proves the PR #3880 behaviour did not change; `cleanup` can take it.
- Run against this slot's database: `itilUpdateWriters` 17/17, `itilUpdateWritersContract` 8/8,
  `itilSecondBoardSurfaces` 32 covered + 12 todos, `itilImpactUrgency` 12/12,
  `itilCreateWriters` 21/21, all 65 files of `packages/tickets/src/actions` (530 tests) and the
  bundle contract suites. Not this group's: five `packages/user-activities` files fail to resolve
  `@alga-psa/core/capability` through `packages/db/src/lib/seatTicketWork.ts` (a package-build
  gap, no file of this card involved), two `src/test/unit/api/*.db.test.ts` files need port 5472,
  and `microsoftEmailSetupCallback.test.ts` has two `warn`-count assertions unrelated to tickets.

### Commit group 10 — `priority-pickers` (done)

Landed: `filterPrioritiesForBoard` / `priorityFitsBoardKind` in
`shared/lib/tickets/boardPriorityOptions.ts` (re-exported at
`packages/tickets/src/lib/boardDefaultPriority.ts`), used by Quick Add, ticket detail, the hero,
Boards settings, the CSV import dialog, the surveys trigger form, the service-request editor, the
from-asset dialog and the Huntress screen; the family and the board's kind carried on
`TicketFieldOptions` and both workflow designer pickers narrowing by the fixed board; the
Activities inline picker and the co-managed option search asking by board; the webhook and RMM
lookups restricted to ticket priorities (and the webhook one to the mapped board's family);
`GET /api/v1/tickets/priorities?board_id=` with `itil_priority_level`; mobile asking the API by
board. Tests: the helper's cases in `boardDefaultPriority.test.ts` (T171),
`server/src/test/unit/itilPriorityPickersContract.test.ts` (11 cases),
`server/src/test/integration/itilPriorityPickers.integration.test.ts` (4 cases), the mobile hook's
board cases, and nine surface probes.

- **One client helper, and a scan that keeps it the only one.** T183 walks every `.tsx` under
  `packages`, `server/src` and `ee` and fails on a component that filters a priority list by
  `is_from_itil_standard` itself. That is what stops the six copies from growing back; the helper
  also takes the `{ value, label, is_from_itil_standard }` option shape the ticket screens hold,
  not only a priority row.
- **The workflow designer narrows in the filter, not in the loader.** The second copy
  (`ee/packages/workflows`) receives its data through injected actions and cannot call a server
  action of its own, so adding a board-scoped lister there would have meant a new injected
  dependency in every host. Both copies instead narrow `ticket-priority` in
  `filterWorkflowPickerOptions`, which now also takes the loaded data so it can read the fixed
  board's `priority_type`. The payload carries both halves: `TicketFieldOptions.boards` gained
  `priority_type` and its `priorities` gained `is_from_itil_standard`.
- **Only the create-side actions declare the board dependency.** `tickets.create` and
  `assets.create_maintenance_ticket` now say `['board_id']` on their priority picker.
  `tickets.update_fields` has no board input — its board comes from the ticket — and declaring
  `['ticket_id']` there would render an unresolved-dependency hint instead of a list, so it was
  left alone and its priority list stays the tenant's whole ticket set.
- **The CSV dialog maps per row, not per default board.** A mapping is per priority *name*, and a
  name can appear on rows of several boards, so the dialog collects the board kinds of the rows
  that use each name: one kind offers that family, two kinds offer nothing (no single priority
  fits both) and "Create new" is refused as soon as one of them is ITIL.
- **The service-request editor's own `getDefaultPriorityId` is gone**; it imports the shared one.
  Its priority select also used to list every ticket priority on a board with the tenant's own
  priorities, which is the bug T176 names.
- **Mobile keeps its old heuristic as the fallback.** With a board id the server answers with the
  board's list (the new `board_id` parameter) and the hook shows it as it came; without one — an
  older screen, a cached payload — it still narrows by the current priority's family. The cache
  key gained the board so one board's list cannot be served to another.
- **`DB` note:** the mobile suite cannot run in this worktree (`ee/mobile/node_modules` is not
  installed, so `expo/tsconfig.base/tsconfig.json` is missing and all 17 files fail to transform);
  its two new cases are written and will run where mobile dependencies are installed. The
  `packages/integrations` typecheck needs `NODE_OPTIONS=--max-old-space-size=8192` on this machine.
- Run against this slot's database: `itilPriorityPickers` 4/4, `itilSecondBoardSurfaces` 41
  covered + 3 todos (only `board-lifecycle`, `board-type-switch` and `sla` are left),
  `itilPriorityPickersContract` 11/11, `boardDefaultPriority` 14/14, the 13
  `packages/tickets/src/components/__tests__` files, `packages/surveys` 10/10 and
  `packages/co-managed` 588/588. One group-7 contract assertion was reconciled: it named
  `error instanceof TicketBoardFieldError`, which `writers-create` replaced with
  `isBoardFieldRuleError(error)`.

### Commit group 11 — `board-lifecycle` (done)

Landed: `packages/tickets/src/services/boardLifecycle.ts` — `createBoardCore`, `updateBoardCore`,
`deleteBoardCore` plus the status seeding, the copy and the delete cleanups they own; the three
server actions reduced to guard + transaction + error shaping; `BoardService` calling the same
three; the create order (board → ITIL setup → default priority → statuses) with R1, R3 and R7
applied; `default_assigned_team_id` stored; the create result and `BOARD_CREATED` carrying the row
as it is after setup; the onboarding wizard's board going through the create;
`server/src/test/integration/itilBoardLifecycle.integration.test.ts` (11 cases),
`server/src/test/unit/itilBoardLifecycleContract.test.ts` (6 cases) and the surface probe.

- **Why a service and not `lib/`.** The functions need `ItilStandardsService` and the board status
  actions, which are server-only; `services/` is where `itilStandardsService` already lives, and
  `lib/` holds modules client components import.
- **The REST delete now refuses what the web refuses**, and passes `force: true` because an API
  caller cannot answer a second prompt — the blocking checks (default board, inbound defaults,
  sender route, settings, tickets) still block, and only the "there are categories, confirm" prompt
  is answered for it. A refusal becomes `ConflictError`, a missing board `NotFoundError`, and a
  refused *shape* (R1/R3) a 400 rather than a 500.
- **The reference-data import could not call the create** (F111, deviation recorded in the PRD):
  `packages/tickets` depends on `packages/reference-data`, so the import may not import back — the
  package says so itself where its board delete refuses. It takes R7 from the shared rules module
  both sides use, so an imported board gets a default priority; its statuses were already seeded
  there, and a `standard_boards` row carries no ITIL kind, so there is no ITIL setup to run. The
  onboarding wizard *can* import tickets (it already calls `createBoard` from its settings step),
  so its board goes through `createBoardCore` with the statuses the wizard collected.
- **Three existing suites were reconciled**, all this card's own doing: the board mutation-guard
  harness needed a thenable query builder, because the create now asks the shared rules for its
  default priority; `ticketPeripheralTenantScoped.contract` reads the lifecycle service as part of
  the board surface (that is where the scoped queries moved); and `boardService.writable` now pins
  the delegation and the 400, because releasing the previous default moved into the core — a case
  the integration suite picked up.
- **`copyBoardTicketStatuses` keeps returning its count**: an integration test asserts it, and the
  first attempt at the re-export dropped it.
- Run against this slot's database: `itilBoardLifecycle` 11/11, `itilBoardLifecycleContract` 6/6,
  `itilSecondBoardSurfaces` 42 covered + 2 todos (`board-type-switch` and `sla`),
  `boardCopyTicketStatuses` 1/1, `itilBoardDeletionCleanup` 5/5, `itilBoardFieldRules` +
  `itilCategoryBoardRules` 55/55, all 171 test files of `packages/tickets/src/{actions,lib}`
  (1,462 tests), `packages/onboarding` 12/12 and `packages/reference-data` 36/36.

### Commit group 12 — `board-type-switch` (done)

Landed: `summariseBoardTypeSwitch` and `switchBoardTypeCore` in the lifecycle service; the
`getBoardTypeSwitchSummary` and `switchBoardType` actions behind the board mutation guard; the
board update delegating a kind change to the switch; the read-only board type and the
`board-change-type-button` + confirmation in `BoardsSettings`; the strings in every locale;
`server/src/test/integration/itilBoardTypeSwitch.integration.test.ts` (12 cases),
`server/src/test/unit/itilBoardTypeSwitchContract.test.ts` (5 cases),
`packages/tickets/src/components/settings/BoardsSettings.boardTypeSwitch.test.tsx` (2 cases) and
the surface probe.

- **The switch is not `handleItilConfiguration`.** That function also assigns the ITIL SLA policy,
  which D1/D6 forbid on a switch, so the switch calls the two seeding steps directly and never
  touches `sla_policy_id`. It also drops `cleanupUnusedItilStandards`: priorities are tenant-wide
  (another board may use them) and categories belong to their board (D9), so a switch away from
  ITIL deletes nothing — T201 is the test that says so.
- **A switch to the tenant's own kind writes no category at all.** The standard copies keep their
  `standard_category_id` and their flag; what makes them editable is the board's kind, because
  every lock the `category-rules` group added reads `boards.category_type` (R2). Keeping the link
  is also what lets a switch back re-use the same rows instead of inserting a second set.
- **The summary counts rows whose stored priority will not fit afterwards** — open tickets,
  inbound defaults, templates and recurring definitions — and states the board's SLA after the
  switch from `boards.sla_policy_id` and its targets' families. Nothing in it is a count of what
  will be changed: the switch changes none of them (D3).
- **The board update now delegates.** `updateBoardCore` ran `handleItilConfiguration` and
  `cleanupUnusedItilStandards` itself on a kind change; it now calls `switchBoardTypeCore` with
  `publish: false` (it publishes its own `BOARD_UPDATED` for the whole patch) and re-reads the row,
  because the switch re-settles the default priority. So a REST `PUT` with a changed kind runs the
  switch, which is F120.
- **The dialog renders in its own test file.** Every `BoardsSettings` suite carries its own mock
  preamble; this one copies it and un-stubs `ConfirmationDialog`, because the summary and its two
  buttons are the thing under test. The harness's `Button` mock maps `id` to `data-testid`, which
  is why the test looks the button up that way.
- **Two Italian and Dutch glossary rules** rejected the first draft of the strings: `board` must be
  `bacheca` in Italian and `bord` in Dutch, and `{{count}} open tickets` is identical in English
  and Dutch, which the audit counts as untranslated. Both fixed; `npm run test:i18n` and
  `npm run i18n:audit` pass with the pseudo-locales regenerated.
- Run against this slot's database: `itilBoardTypeSwitch` 12/12, `itilBoardTypeSwitchContract` 5/5,
  `BoardsSettings.boardTypeSwitch` 2/2, `itilSecondBoardSurfaces` 43 covered + 1 todo (`sla`),
  `itilBoardLifecycle` 11/11, `itilBoardDeletionCleanup` 5/5 and the 10 test files of
  `packages/tickets/src/{components/settings,actions/board-actions}`.

### Commit group 13 — `sla` (done)

Landed: `packages/tickets/src/lib/slaIntegrationHooks.ts` (both hooks on `globalThis`, with a
startup assert), registration moved from `WorkspaceRouteLayout` to `initializeApp`, ITIL setup
failing loudly on a PSA tenant with no hook, the
`20261123090000_flag_itil_standard_sla_policy.cjs` migration, `sla_policies.is_itil_standard` as
the way the policy is found in `itilSlaService`, `ItilStandardsService` and `ensureSlaParity`,
`topUpItilSlaTargets`, `shared/lib/sla/itilSlaDefaults.ts` as the one definition of the targets and
thresholds, and `TICKET_SLA_STAGE_*` built from the ticket's own SLA with
`shared/lib/itil/slaTargets.ts` deleted. Tests:
`server/src/test/integration/itilSlaPolicy.integration.test.ts` (8 cases),
`server/src/test/unit/itilSlaContract.test.ts` (9 cases),
`server/migrations/__tests__/itilSlaPolicyFlagMigration.integration.test.ts` (5 cases), the
rewritten `shared/services/tickets/__tests__/ticketSlaStageEvents.test.ts` (5 cases) and the last
surface probe.

- **The production-build question is settled, without a production build.** T214 bundles the hooks
  module twice with esbuild — the artefact-level form of "Next builds separate instances" — and
  registers through one bundle, reads through the other. Rewriting the store as a module variable
  makes that test fail (checked), so it is a real proof rather than a restatement.
- **The stage-entered event moved to where the SLA starts.** The SLA is stamped by the
  `TICKET_CREATED` subscriber, after the create commits, so at create time a ticket has no policy
  and no due time: the two create sites could only have guessed them. The subscriber now publishes
  `TICKET_SLA_STAGE_ENTERED` with the policy and the resolution due time it has just written, and
  the close paths compare the close time with that same due time. The workflow-event contract
  catalogue moved its `TICKET_SLA_STAGE_ENTERED` site accordingly, and its ticket fixture gained
  the three SLA columns.
- **`isSlaBreached` and `getEscalationLevel` went with `slaTargets.ts`.** They are on the
  `cleanup` group's dead-code list, but they were the only remaining callers of the deleted table
  of hours, so they could not outlive it. Nothing outside their own file imported them.
- **The ITIL setup is now able to fail**, which is what F123 asks for; the `board-lifecycle`
  group's suites register the hook in their fixture because an ITIL board create on a PSA tenant
  now refuses without it — the same thing `initializeApp` does at boot.
- **T227 is pinned, not driven.** Closing a ticket through the action reaches `_cancelSlaFn`'s
  replacement, `getSlaCancellationHook()`, at both call sites; standing up a full close (bundles,
  close rules, event bus) adds no coverage of "the hook is reachable", which T214 and T226 prove
  directly at the module boundary.
- **No expected-fail rows are left in the surface suite**: all 44 rows are covered, so the empty
  `it.todo` block is now declared only while something is still pending (vitest errors on an empty
  `describe`).
- Run against this slot's database: `itilSlaPolicy` 8/8, `itilSlaContract` 9/9,
  `itilSlaPolicyFlagMigration` 5/5 (with `TEST_DB_PORT=5432`, as the migration suites wire their
  own env), `ticketSlaStageEvents` 5/5, `itilSecondBoardSurfaces` 44/44, `itilBoardLifecycle`
  11/11, `packages/sla` 204/204, `packages/tickets` {actions,lib,services} 1,462 and the 450
  workflow-event contract cases.

### Commit group 14 — `cleanup` (done)

Landed: `server/src/lib/utils/itilUtils.ts`, `packages/tickets/src/lib/itilUtils.server.ts` and
`server/src/lib/models/ticketCategory.tsx` deleted; `packages/tickets/src/lib/itilUtils.ts` down to
the matrix re-export; `getAvailablePriorities`, `getAvailableCategories` and the stray
`console.log('categories', …)` gone from `ticketFieldOptionsActions`;
`boards.display_itil_impact` and `display_itil_urgency` dropped by
`20261123093000_drop_board_itil_display_columns.cjs` and removed from the row types, the board
create, the dev seed, the co-managed portable catalogue, the category action's `boardConfig` and
the three screens that carried them;
`server/src/test/unit/itilCleanupContract.test.ts` (5 cases) and the T232 case in the board
lifecycle suite.

- **The dropped columns are still accepted.** T232 asks for a request that still sends them to be
  "accepted and ignored", and both board input schemas are `.strict()`, so removing the keys would
  have turned an older client's payload into `Invalid board input`. They stay in the schema and are
  stripped by a `.transform()`, so nothing reaches the insert; the REST *response* schema no longer
  describes them.
- **`getTicketCategoriesByBoard` was still selecting them**, which the integration suites caught
  as soon as the migration ran. Its `boardConfig` is the board's two kinds now — whether a form
  shows Impact and Urgency follows from `priority_type` (R4), which is what the screens already
  read.
- **The migration lint needed two annotations** (R5 for the single-row policy flag update, R1 for
  the partial unique index, R3 for the column drop); the R3 one has to sit on the `dropColumn`
  line itself, not above the `alterTable` call.
- Run after the change: `packages/tickets` {actions,lib,services} 1,462 and {components} 938,
  `packages/integrations` email actions 142/142, `itilCleanupContract` 5/5,
  `itilBoardLifecycle` 12/12, `itilCategoryBoardRules` + `itilSecondBoardSurfaces` 72/72, and
  `npm run test:migration-lint` 54/54. Not this group's:
  `packages/tickets/src/components/TicketingDashboard.printLabels.test.tsx` cannot resolve
  `packages/ui/src/hooks/useRangeSelection.ts`, a file that does not exist in this worktree.

### Round 3 housekeeping

- **The eight `inboundTicketDefaultsActions.location.test.ts` failures were this card's**, from the
  `email-hotfix` save check (R3): the file's fake knex served `inbound_ticket_defaults`, `statuses`
  and `client_locations` only, so `findBoardFieldProblems` found no board and no priority and every
  case came back "the selected priority no longer exists". The fixture now owns a board and a
  priority of the tenant's own family — the fitting pair — and all nine cases assert what they
  asserted before. The `Cannot convert undefined or null to object` throw went with it: it was the
  same missing rows, not a defect in the action for an update that touches neither client nor
  location.
- **The round-2 WIP stash was dropped, not applied.** `stash@{0}` held the code half of
  `category-rules`, which `cd2edeb245` then landed in full (the stash's `boardFieldRules.ts`,
  `itilStandardsService.ts` and `ticketCategoryActions.ts` are strictly older than HEAD's). Applying
  it would have reverted the finished group. No stash of this card's is left.

### Group 15 — guard

- **Two shapes, not one.** The guard fails on a direct read of `priorities`/`categories` *and* on a
  direct write of `tickets.priority_id | category_id | subcategory_id | board_id`. A read-only
  guard would have let the next alert writer insert its own priority; a write-only guard would have
  let the next picker offer a value the server then refuses. Both allow-lists are explicit and
  short, and each entry says why the file owns those rows.
- **The write window had to be bounded.** The first draft read 900 characters after every
  `table('tickets')` and flagged `itilStandardsService.ts:355`, where an unrelated later statement
  mentioned `priority_id`. The payload is now cut at the next `table(`/`from(` call and capped at
  500 characters, so a `.update({ sla_policy_id: null })` on tickets followed by a `priorities`
  sweep is not read as a field write.
- **`--root` exists for the test.** T234 writes a throwaway tree with one offending file and runs
  the guard against it, so the failing case is proved on a fixture instead of by breaking the
  repository. The third fixture case pins the allow-list: the same query inside
  `shared/lib/tickets/boardFieldRules.ts` is not a violation.
- **T235 names the writers.** It is a containment check over the PRD's refuse/fall-back table —
  each writer file must still mention the rule entry point it goes through
  (`prepareTicketCreateFields`, `prepareTicketFieldPatch(OrThrow)`, `findBoardFieldProblems`,
  `resolveTicketPriorityFields`, `defaultPriorityForBoard(Row)` or
  `boardFieldPolicy: 'fallback'`). A writer that drops the import fails here, in a test that names
  the file, before the guard's broader scan reports it as a bypass.
- Run after the change: `npm run guard:ticket-board-field-rules` clean on the repository and
  `itilBoardFieldRulesGuard` 5/5.

### Group 16 — docs

- **The old guide described a product that was never built.** `/api/itil/*` endpoints, an
  `itilService` with keyword auto-categorisation, `itil_category` / `sla_breach` /
  `escalation_level` columns on `tickets`, an escalation workflow: none of it exists. The rewrite
  keeps only what is in the repository, and `itilDocumentation.test.ts` checks every file, table,
  column and function the document names — a doc that drifts back into fiction fails a test.
- **The report's category sections were comparing the wrong thing.** They matched the category's
  *family* against `boards.category_type`, which after this plan says nothing: two ITIL rows on two
  different boards passed. They now compare `categories.board_id` with the board the row points at
  (R2), count boardless categories apart, and a subcategory section was added for the other half of
  R2 (a subcategory is a child of the ticket's category, so it sits on the ticket's board).
- **The report test runs the file, not a copy of its SQL.** The script is sent as one simple query
  through a raw connection, the way `psql -f` runs it, so `BEGIN READ ONLY` … `ROLLBACK` really
  brackets it. (`knex.raw` would have eaten the `?` JSON operators as bindings.) One case proves
  the shape the category migration removes — a ticket on the second ITIL board still holding the
  first board's copy — which the old family comparison could not see.
- **OpenAPI needed route metadata, not only a regeneration.** Regenerating alone dropped the two
  board display columns from `BoardApiResponse`; the priority list still documented no `board_id`,
  and the board and category routes did not say what they now refuse. Those descriptions are the
  only API documentation a caller gets, so they were updated and the artifacts regenerated with
  `npm run generate:artifacts` (the MCP and chat registries carry the same descriptions).
- **The removed response properties are a non-additive change** and the CI artifact gate is right
  to stop on them: four entries in `scripts/ci/artifact-drift-allow.json` (two documents × two
  properties) record why — the keys are still accepted on create and update, only the response
  stops describing them.
- Run after the change: `itilDocumentation` 5/5, `itilOpenApi` 6/6, `itilMismatchReport` 5/5,
  `ticketCategoryRestSurface` + `ticketTemplatesApiMcp` 13/13, and
  `node scripts/ci/artifact-drift.mjs --no-generate` reporting only the uncommitted-artifact drift
  this commit carries.

### Three repairs found by the final full run

Running every ITIL suite together at the end turned up three things earlier groups had left
behind. None changes a decision; all three are in the last commit.

- **T129 was pinning code the `sla` group deleted.** It asked for
  `itilPriorityLevel: await itilPriorityLevelForPriority(` in the two ticket actions, but F129
  rebuilt the SLA stage events on the ticket's own policy, start and due time, so the level is not
  in them at all. The test now pins what D8 actually asks for — the level is never read from
  `tickets.itil_priority_level` — and the two imports the change had left unused are gone.
- **`itilBoardDeletionCleanup` was failing on the policy flag.** Its fixture inserts a policy named
  "ITIL Standard" without `is_itil_standard`, and retirement now looks for the flag (F124), which
  is the point: a policy the tenant named that itself is not ours to retire. The fixture sets the
  flag, as the migration does, and a new case holds the other half — an unflagged policy of the
  same name survives the delete.
- **`itilDevSeedCategories` depended on how the suite database was bootstrapped.** It read whatever
  the shared test database happened to hold, which is empty of tenants whenever the suites that ran
  before it bootstrapped with `runSeeds: false`. It now runs `85_itil_priorities.cjs` and
  `86_itil_categories.cjs` itself, in the file order knex would use, inside a transaction it rolls
  back — so it tests the ordering the fix is about and leaves the database as it found it.

### After the groups — the build cycle the from-asset picker closed

`npx nx build @alga-psa/tickets` refused to run: `@alga-psa/tickets -> @alga-psa/inventory ->
@alga-psa/assets -> @alga-psa/tickets`. The first two edges were already there; the third was
`priority-pickers` giving the create-ticket-from-asset dialog the one client helper by importing
`@alga-psa/tickets/lib/boardDefaultPriority` from `packages/assets`. `--nxIgnoreCycles` only hides
it, so the helper moved down instead, to `shared/lib/tickets/boardPriorityOptions.ts` (new entry in
`shared/tsup.config.ts` and in the `exports` map), next to the server half it has to agree with.
`packages/tickets/src/lib/boardDefaultPriority.ts` is now a re-export, the way
`packages/tickets/src/actions/externalLinks/externalLinkPersistence.ts` already re-exports its
shared implementation, so no other picker changed. `packages/assets` imports the shared path and
T177 holds the rule: the dialog reaches the helper through shared and nothing under
`packages/assets/src` imports `@alga-psa/tickets` at all. Nothing else in the plan changed — the
rule, its behaviour and its tests are the same ones, at a lower address.

### The review slot's second ITIL board — data left by the half-built state, not a product defect

The browser check kept reporting that a second ITIL board on the review slot listed no category,
offered only "No Category" in the template picker, and showed nothing on create-from-asset. That
board was made on the slot *after* the category migration had run and *before* per-board seeding
existed, so the then-current code did the old thing: it matched the standard set by name, found the
tenant's own "Hardware" on another board, flagged it, and hung six standard subcategories
(Desktop/Laptop, Mobile Device, Network Equipment, Printer, Server, Storage) on the new board under
that foreign parent. The board therefore held six children whose parent was not on it: the picker
builds its tree from the board's own rows, found no root, and showed an empty list. In a release
the three category groups ship together, so that window does not exist — the migration gives every
existing ITIL board its set and every board made afterwards is seeded.

Repaired on the card's own clone only, no product code and no repair job:

1. `ItilStandardsService.copyItilCategoriesToTenant(trx, tenant, actor, boardId)` — the finished
   per-board seeding, run once for that board, which gave it its own 35 rows, each carrying
   `standard_category_id`.
2. Deleted the six leftovers. Nothing referenced them: no ticket, template, recurring definition,
   inbound default, checklist rule, service-request definition or child category.
3. Cleared `is_from_itil_standard` on the tenant's own "Hardware", which lives on a board whose
   `category_type` is `custom`. `itil_category_remap` has no `unflag` row for it, so the migration
   had left it unflagged and the old seeding re-flagged it minutes later; this is the state the
   migration leaves.

The board now matches the slot's first ITIL board exactly — 35 rows, 35 linked to a standard row,
5 roots, no child parented outside the board — and its ticket screen lists Hardware, Software,
Network, Security and Service Request, each with the ITIL badge.

Audited for a real path with the same ending, as asked: the only writers of `category_type = 'itil'`
are `createBoardCore` (which calls `ItilStandardsService.handleItilConfiguration`) and
`switchBoardTypeCore` (which seeds before it flips the columns); `updateBoardCore` delegates a kind
change to the switch. The three remaining direct inserts into `boards` in product code —
`shared/models/ticketModel.ts` `findOrCreateBoard`, `shared/services/emailService.ts`
`createBoardFromEmail` and the co-managed provisioning step in `ee/temporal-workflows` — never set
either kind column, so the board is `custom` by column default. The dev seeds cover the seeded ITIL
board (`86_itil_categories.cjs`, after `85_itil_priorities.cjs`). No finished path leaves an ITIL
board without its standard set.

### The review slot could not create an ITIL board — a stale runtime and a stale database

The browser check reported that creating a new ITIL board failed with "ITIL board setup needs the
SLA integration: call registerSlaIntegration() at startup of this runtime." (F123's message) and
that no board was made. Two slot conditions, both of them state rather than code:

1. **The runtime predated the `sla` group.** The slot's `next dev` process had been up since
   17:23, the `sla` commit landed at 21:38, and `instrumentation.register()` runs once per process.
   Its boot therefore came from a build with no registration block at all: the slot log has
   `Inbound webhook actions bootstrapped` / `Inbound auth-pause notifications registered` /
   `Inbound quarantine notifications registered` from `initializeApp`, and between the second and
   the third nothing about SLA — neither `SLA integration registered` nor the
   `Failed to register the SLA integration` that a broken import would have logged. Restarting the
   process logs `SLA integration registered` on the first boot, from the same code, unchanged.
   Note for anyone reading the slot log: `initializeApp` does end in
   `Failed to initialize application: Credential vault encryption key is not configured` on this
   clone, but that check runs long after the SLA block (the block is before
   `validateSecretUniqueness`, and `Scheduled jobs initialized` is logged in between), so it does
   not keep the hooks from being registered.
2. **The clone was two migrations behind the branch.** With the hooks registered the create then
   failed on `select * from "sla_policies" ... "is_itil_standard" = $2 - column "is_itil_standard"
   does not exist`: `knex_migrations` ended at `20261122120000_itil_categories_per_board.cjs`, so
   `20261123090000_flag_itil_standard_sla_policy.cjs` (F124) and
   `20261123093000_drop_board_itil_display_columns.cjs` (F134) had never run on it. `npm run
   migrate:ee` applied exactly those two as batch 58.

With the slot in line, the flow works end to end: a new ITIL board created from Settings →
Ticketing → Boards (statuses copied from the existing ITIL board, ITIL Compliant on) is written
with `priority_type = category_type = 'itil'`, 35 categories of its own all carrying
`standard_category_id`, the five copied statuses, and `sla_policy_id` pointing at the tenant's
`is_itil_standard` policy, which holds five targets. No product code was touched for either
condition: a deployment boots once with the code it ships and runs its migrations with it.

### The stale assessment the browser check saw after Save Changes (group 7, F063/F067)

The browser check saved Impact 3 × Urgency 3 from the "All fields" drawer and the form came back
empty, on the old priority, "Not assessed"; a reload showed the saved values. The write was never
the problem — the screen was. `TicketDetails` merges what it *sent* into its ticket
(`setTicket(prev => ({ ...prev, ...changes }))`) and keeps Impact and Urgency in two pieces of state
of its own, and an ITIL write is the one case where the server settles fields the screen never sent:
Impact × Urgency derives the priority (R4) and a direct priority change clears the pair (D5). So the
merge is wrong by construction for exactly these fields.

The file already had this exact rule for a board/client move, with the reason written out
(`movesTicket` → `refreshTicketSnapshot`, which re-reads the row and is the only place
`itilImpact`/`itilUrgency` are set from the server). The fix extends that rule rather than inventing
a second mechanism: `settlesItilFields(fields, hasAssessment)` is true for `itil_impact`,
`itil_urgency`, and for `priority_id` when the ticket *has* an assessment to clear — so a non-ITIL
priority change still costs one write and no read. It is applied at both batch-save call sites, in
`handleItilFieldChange` (the per-field ITIL write, which derives the priority on its own) and in
`handleSelectChange` (the hero's priority picker, D5).

- No new feature or test entry: this is the screen half of T123 and T132, which the integration
  suite proved on the database side. `TicketDetails.itilAssessmentSave.test.tsx` adds four cases at
  the screen; three of them fail on the commit before this one (`'2'` instead of `''` for a cleared
  Impact, `priority-1` instead of `priority-2` for the derived priority), the fourth pins that an
  unassessed priority change performs no extra read.
- Not changed: the optimistic merge itself, and nothing in the shared resolver. The resolver was
  already right (4992355838) — the screen simply never asked what it had decided.

### The list/detail mismatch the browser check saw on a second ITIL board (group 6, F057)

The browser check saved a ticket's category to "Network" on the second ITIL board and the detail
screen showed it correctly, but the freshly loaded ticket list — both the board's own tab and the
all-boards tab — showed "Unknown Category" for the same ticket. The write was right; the list's
label lookup was wrong by construction, for a reason adjacent to F057 rather than a new defect in
it.

F057 de-duplicates the category list the list screens hold to one row per standard category (R9):
every ITIL board keeps its own copy of "Network" (D7), so a tenant-wide list would otherwise show
"Network" once per board. `getTicketFormOptions` (`optimizedTicketActions.ts`) and the portal's
`loadOptions` both run the categories through `standardCategoryFilterOptions`, which returns the
de-duplicated `categories` *and* an `aliases` map (another board's copy → the kept representative)
so a stored filter value naming a dropped copy is translated instead of lost. Both screens kept the
`categories` half and discarded `aliases`. A ticket's own `category_id`/`subcategory_id`, though,
names whatever board it is actually on — on the second ITIL board that is exactly the copy the
dedup just dropped — and `formatCategoryLabel` (`ticketListPresentation.ts`) matched it by plain
`===` against the thinned list, so a ticket on a board whose copy was not the kept representative
read as unknown. The single-ticket detail screens were never affected: they load the categories of
the ticket's own board only (`getConsolidatedTicketData`), where there is nothing to de-duplicate.

Fix: `formatCategoryLabel` takes an optional `aliases` map and resolves `category_id` and
`subcategory_id` through it before matching, the same translation `ticketViewSettings.ts` already
applies to a stored filter value. Both call sites now carry their aliases through to it:
`TicketingDashboardContainer` passes the consolidated options' `categoryAliases` to
`TicketingDashboard`, which threads it into `createTicketColumns`; the client portal's `TicketList`
now calls `standardCategoryFilterOptions` directly (rather than the `dedupeStandardCategoriesForFilter`
wrapper, which only returns the categories half) and keeps the aliases in state alongside the
de-duplicated list.

That first pass got the client/contact profile tab wrong, and the review caught it: it claimed
`MspClientTickets`/`MspContactTickets` need no change because their categories come from
`ClientCrossFeatureContext` — but the context's own `getTicketFormOptions` *is* the de-duplicating
function, so the profile tab's list had exactly the same "Unknown Category" on a ticket carrying a
second ITIL board's copy. `ClientDetails` now keeps `categoryAliases` beside `categories` in its
ticket-form-options state and passes it as `initialCategoryAliases` on the render props
(`ClientTicketsRenderProps`, `ContactTicketsRenderProps`); both cross-feature providers (MSP and
AlgaDesk) hand it to `MspClientTickets`/`MspContactTickets`, which pass it to `createTicketColumns`
as `categoryAliases`. Same map, same translation, three screens.

- T109's contract test pinned the exact `dedupeStandardCategoriesForFilter` import line; switching
  the import updates the test's assertions to match (still proves the same de-duplication behaviour,
  T109's description in `tests.json` is unchanged and still true) and adds one asserting the row
  label passes `categoryAliases` through.
- New coverage: `ticketListPresentation.test.ts` gets `formatCategoryLabel` cases (none existed
  before) — a direct match with no aliases, the alias translation for both `category_id` and
  `subcategory_id`, and that an id with no alias and no direct match still reports unknown. No new
  feature or test id: like the TicketDetails fix above, this is the list-rendering half of F057's
  existing one-entry-per-standard-category rule, not a new rule.
- Verified live on this slot (one headless sign-in + screenshot of `/msp/tickets`, both the "QA
  Second ITIL" tab and "All tickets"): the ticket that previously read "Unknown Category" now shows
  "Network" in the list, matching the detail screen.

### Four repo gates the later groups left red, and three sharper edges

The review ran the repository's own contract gates on the branch and found four reds, all this
card's doing, plus three smaller things. None of them is a rule change; each is a gate catching a
file the groups moved.

- `ticketCategoriesRoute.test.ts` still described the pre-F039 route: it asserted the ITIL *flag*
  was the filter and pinned the five-column `select`. The route asks `listCategoriesForBoard`, which
  reads the whole row and is filtered by `board_id` on an ITIL board too (D9), and the route then
  projects the picker fields. The fixture now gives the second ITIL board its own copy of the
  standard pair — which is what the migration and the per-board seeding actually leave — and the
  cases assert the board predicate, the projection on the board path and the five-column select on
  the no-board path. The two sibling category tests were reconciled in commit 5871f630e9; this one
  was missed.
- `searchEventPublishing.contract.test.ts` (T068) read `boardActions.ts` for `BOARD_CREATED`.
  F103/F110 moved create/update/delete into `services/boardLifecycle.ts`, which both the web action
  and `BoardService` call, so the test reads the lifecycle module too.
- `readAuthorizationCoverage.contract.test.ts`: F086 gave the two Activities priority writers a
  read of `tickets` (`resolveTicketPriorityWrite` loads the board/priority/Impact/Urgency of the row
  it is about to write so the shared rule can refuse a priority that does not fit). Both exports
  already carry that same unguarded ticket write in `permissionCoveragePinned`, and the row never
  leaves the action, so they are pinned with that reason rather than given a kernel decision the
  Activities grid has never had — a gate there is a product change, not this card's. The stale
  `boardActions.ts#updateBoard` pin is deleted: the board update no longer reaches the cleanup read.
- `permissionCoverage.contract.test.ts` was red too (the review listed four gates; this is the
  fifth). Two of its four violations were `switchBoardType`/`getBoardTypeSwitchSummary`, which *do*
  check `ticket_settings:update` — through `boardMutationGuard`, which hands the checker to the
  board policy as a value (`evaluateBoardMutationPolicy(user, action, hasPermission)`), so neither
  a reader nor the analysis sees a check at the call site. That half is now a named function,
  `checkBoardMutationPermission`, which also retires the pins `createBoard`, `updateBoard`,
  `deleteBoard` and `deleteBoardLegacy` carried for the same blind spot. The other two
  (`getPrioritiesByBoardType`, `getTicketCategoriesByBoard`) are unguarded picker reads, as their
  siblings have always been; they became *visible* only because the shared rule lists the rows with
  a plain function instead of the db helper the analysis does not enter. Pinned with that reason
  rather than given a permission the pickers' callers may not hold — a gate there is a product
  decision, not this card's. `deleteReferenceDataItem` left both pinned lists: group 5 gave it a
  real `ticket_settings` check. Net: five pins out, two in.
- `themeContract.test.ts`: four touched components added raw palette classes over their baseline
  (`text-amber-600` on the inbound-defaults warning, the QuickAddTicket "Not assessed" row, the
  BoardsSettings board-type help button, the TicketInfo "Not assessed" row). They now use the
  semantic utilities (`text-warning`, `text-muted-foreground`, `text-foreground`, `border-border`).
  Worth knowing for the next one: writing `text-[rgb(var(--color-text-500))]` instead would push a
  file over the *other* baseline — three `var(--color-…)` occurrences make a file "themed", and a
  themed file's pre-existing inline colour literals then have to be in the literal baseline.
- `standardCategoryFilterOptions.ts` held a literal NUL inside the `rank()` template string, so git
  treated the whole file as binary and the diff was unreviewable. It is `\0` now.
- `ticketImportActions.ts` called `prepareTicketCreateFields` per row while the comment claimed one
  question per destination board. The answer depends only on (board, priority, category) and nothing
  in the resolution loop writes those rows, so it is memoised on that triple and the comment says so.
  That move left T138's wiring half reading for the literal `boardId: destinationBoardId`, which the
  memo helper no longer spells out, so the assertion was realigned on what the rule actually needs:
  the per-row call passes the row's own `destinationBoardId`, and the board is part of the memo key,
  so two rows on different boards can never share one answer. Lesson for text contracts: pin the
  argument the rule depends on at the call site, not a property name inside a literal that a helper
  may hoist.
- The guard only saw `.table('tickets')`/`from('tickets')`, so a writer reaching the table through
  `tenantScopedTable(trx, 'tickets', tenant)` was invisible. It now matches the helper shape as well
  — and, to stay honest about what it can judge, reads only an object-literal payload up to its own
  closing brace (an `.update(slaUpdateData)` followed by an event log carrying `priority_id` was a
  false positive). A payload built elsewhere is still out of its reach by construction; those
  writers are what the F136 contract test lists. Two fixtures pin both halves.

### PR gate round — merging main, and the four defects it named

**1. Merge of `origin/main` (141 commits).** Two content conflicts, both resolved by keeping both
sides' intent:

- `packages/tickets/src/lib/ticketListPresentation.ts` — main narrowed `formatCategoryLabel`'s
  record parameter to `Pick<ITicketListItem, 'category_id' | 'subcategory_id'>`; this branch added
  the R9 `aliases` argument. The merged signature carries both.
- `server/src/test/unit/product/support/permissionCoveragePinned.ts` — main deleted the
  `cancelScheduledComment` pin (its commit added the permission check); this branch deleted the
  `updateBoard` pin (board-lifecycle gave it one). Both deletions belong in the merge: keeping
  either line fails `permissionCoverage.contract.test.ts`, which is how the mistake was caught.

The three migrations of this plan still sort after everything main added (main's last is
`20261122000000`); `lint:migrations` passes with 20 annotations honoured. `npm run
generate:artifacts` (OpenAPI CE/EE, MCP + chat registry, pseudo-locales) reproduced the merged
files byte for byte, so nothing was hand-merged.

**2. An explicit clear now clears (`shared/lib/tickets/boardFieldRules.ts`).** A patch that named
both `itil_impact` and `itil_urgency` as empty fell through to the "a priority on its own" branch,
where `keepAssessment` handed the stored pair back: the clear was silently lost. The branch now
treats "both halves named" as an explicit clear — the ticket becomes "Not assessed" and keeps its
priority. One half on its own is still refused (R4).

Where the shape can come from: not from workflow `tickets.update_fields` as the note assumed — its
patch schema has no `itil_impact`/`itil_urgency` keys (`shared/workflow/runtime/actions/
businessOperations/tickets.ts:753`), and neither does the REST ticket update schema. The shape
reaches the rules through `TicketModel.updateTicket`, which is the funnel those two paths use, so
that is what T240 drives end to end beside the rule-level case. The ticket screen saves one ITIL
field per write and offers no empty option ("Not assessed" is a display state), so it cannot send a
half clear.

**3. The guard's read half now finds a read by the table name, not by the call syntax.**
`enclosingCallee()` walks back over balanced brackets to the call that holds the literal and reads
its callee, so `tenantScopedTable(trx, 'categories', tenant)`, `db.tenantJoin(query, 'priorities as
p', …)`, `.leftJoin('categories as cat', fn)`, `tenantLeftJoin(trx, tenant, q, 'categories as cat',
…)`, `trx('categories')` and a call split over several lines are all seen; a compared string
(`dataType === 'categories'`) has no table callee and is not a read. The reviewer's "about 30 reads
through `tenantScopedTable(...)`" was right in substance — the real count is 160 reads in 63 files.

Each of the 63 is now on the read allow-list with its reason, in five groups: the rules and the
seeding (6 files), category/priority CRUD and the REST surfaces over it (6), mapping lookups
narrowed by board through the shared rule (4), one-row label lookups (8, later 9 with
`shared/lib/tickets/boardFieldFallbackTrace.ts`, which names a priority or category the rules
already decided on), and display joins that label a row already chosen (26); plus the cross-board feeds that go through
`listCategoriesForBoard` / `standardCategoryFilterOptions`, the onboarding wizard and the CSV
import that create the rows, and the project-task priorities (`item_type = 'project_task'`, a
different family). The list is checked both ways: an entry whose file no longer reads the tables is
reported as stale, so it cannot rot. `src/test-utils` joins `test/__tests__/e2e` as a skipped
directory.

Two surfaces the wider scan found that R9 had missed — both list every category of the tenant, so
after the migration they would show one entry per ITIL board:

- `packages/documents/src/actions/kbArticleActions.ts` — the knowledge-base category picker.
- `packages/inventory/src/lib/ghostUsage.ts` — the ghost-usage review filter.

Both now de-duplicate through `dedupeStandardCategoriesForFilter`. They are recorded as additions
to the feature list in the PRD's deviations section.

**5. One board create, for the reference-data import too (F111).** The import inserted its own
board because `@alga-psa/tickets` depends on `@alga-psa/reference-data` and the dependency cannot
run the other way. It now goes through a registry the way the SLA hooks do:
`packages/reference-data/src/lib/boardCreator.ts` holds the creator on `globalThis`,
`packages/tickets/src/services/registerBoardLifecycle.ts` registers `createBoardCore` with it, and
`server/src/lib/initializeApp.ts` calls that at startup beside the SLA registration. An import with
no registration refuses (the row is skipped with the reason) instead of inserting a board of its
own.

Two things the direct insert had been getting wrong, now gone with it: the standard board's
`category_type`/`priority_type` were never mapped, so importing a standard ITIL board produced a
custom board; and `BOARD_CREATED` was published twice for an imported board (once by the import,
once by the create). T194 is now a behaviour test in
`server/src/test/integration/itilBoardLifecycle.integration.test.ts`: it imports a standard ITIL
board and checks the kind, the ITIL default priority, the seeded statuses, the board's own copy of
the standard categories, the SLA policy and the single event — and that the import refuses with no
creator registered. The contract test keeps only the structure (reference-data must not import the
tickets package; `initializeApp` must register).

A regression of the earlier onboarding change surfaced here: the wizard clears the board's default
statuses before its own loop, and since the board create now writes those statuses first, the loop
found them "already there" and left the board with no open default. The loop names the wizard's
default again when the status already exists.

**4. T214 on a production build.** The double-bundle unit test stays the fast proof; this is
the slow one, and it ran:

```
npm run build                                   # CE production build
cd server && NEXTAUTH_URL=http://localhost:3116 next start -p 3116
ALGA_BASE_URL=http://localhost:3116 ALGA_EMAIL=… ALGA_PASSWORD=… ALGA_API_KEY=… \
  node scripts/check-itil-sla-on-production-build.mjs

[itil-sla-production] signed in as … (no MSP page rendered)
[itil-sla-production] createBoard=7f83ad773f346cf5e778b3616e2a2b3ba46ed331c9 through /auth/client-portal/signin
[itil-sla-production] server action → board 47d4052c-… sla_policy_id=962d0220-…
[itil-sla-production] REST → board 47642141-… sla_policy_id=962d0220-…
[itil-sla-production] OK: a new ITIL board gets its SLA policy on a production build.
```

Both boards came out with the tenant's `ITIL Standard` policy (`is_itil_standard = true`), 35
categories of their own and 5 statuses, with no MSP page rendered in the process — the session is
made through `/api/auth` and the action is posted to a client-portal route that the server
reference manifest lists for it. The production build showed nothing the plan did not expect.

It is kept as `scripts/check-itil-sla-on-production-build.mjs`: it finds the action id in the
built client chunks, picks a non-MSP route from the manifest, signs in, creates a board both ways
and deletes them again. It is not wired into CI — it needs a built, started server and a seeded
user — so it stays a hand-run check beside the unit test. The test boards and the temporary API key
it needed were removed from the slot afterwards.

**8. The board type switch, driven in the browser on the slot.** Signed in headless, Settings →
Ticketing → Boards, both directions:

- *Custom → ITIL* on a board with five open tickets. The summary said: "Nothing on the board is
  rewritten. These keep a priority the board will no longer offer, and need attention: 5 open
  tickets, 0 inbound email defaults, 0 ticket templates, 0 recurring schedules" and "This board has
  no SLA policy, so new tickets get no due dates." The database agreed on every count before the
  confirm (5 open tickets, no templates, no defaults, no schedules). After the switch the board is
  `itil`/`itil` with 38 categories (its own three plus the standard 35), an ITIL default priority,
  no SLA policy (D1: a switch never assigns one) and its five tickets untouched — the ticket list
  shows them still on their old custom priority, which is R5/D3.
- *ITIL → custom* on a board with no tickets. The summary named the board's policy by its effect,
  not its name alone: "Policy 'ITIL Standard' has no targets for the priorities this board will
  use, so new tickets get no due dates." After the switch the board is `custom`/`custom`, keeps its
  SLA assignment (nothing is reassigned) and keeps its category rows; the board opens and lists
  normally.

Seen and not fixed: after a switch the editor marks "Priorities & statuses" and "Display &
behaviour" as *Unsaved*, because the form still holds the values from before the switch while the
board row has moved on. Saving from there cannot produce a mixed board — the update refuses a kind
change — so this is cosmetic; it is noted rather than fixed in this card.

Both runs were interrupted twice by the slot's shared Postgres answering "sorry, too many clients
already" (the cluster sat at 188–199 of 200 connections, most of them other worktrees'); the same
failure the previous browser check recorded. Re-running after releasing this slot's idle
connections succeeded. That is slot capacity, not this branch.

**7 (follow-up). The eight named source-text suites, checked one by one.** T227 was the one real
gap (fixed above, in `itilSlaContract.test.ts`). Checking the rest against the PRD's own
"Tests that pin source text rather than behaviour" section found it already covered six of the
eight (`itilCreateWritersContract`, `itilUpdateWritersContract`, `itilImpactUrgencyContract`,
`itilPriorityPickersContract` via T172/T173/T175–T177/T179, `itilBoardLifecycleContract`,
`itilBoardTypeSwitchContract`) with a named integration suite or shared-helper test holding the
actual behaviour for every entry — confirmed by grepping each integration file for the T-ids its
contract sibling claims. The two `standardCategories.contract` files were missing from that
section entirely:

- `TicketList.standardCategories.contract.test.ts` already drives `standardCategoryFilterOptions`
  directly in its last case (five rows in, the kept list and alias map asserted) — behaviour, not
  text. Nothing to convert; it was undocumented, not unfixed.
- `MspClientTickets.standardCategories.contract.test.ts` was pure text with no pointer to where
  the alias resolution it wires is proved. It wires a prop through four React layers with no
  behaviour of its own; the resolution is `formatCategoryLabel` (driven in
  `ticketListPresentation.test.ts`) and the de-duplication behind it (driven in
  `itilCategoryFilters.integration.test.ts`, T107). A render test of the profile tab would exercise
  that same resolver again through a data-fetching table component, not add coverage, so it stays
  text — now with the pointer the other six files already carry.

Both are added to the PRD's deviations section so the audit covers every suite the chore named.

### Source-text tests converted to behaviour (PR gate, second pass, item 2)

The five picker items and the client profile tab are now driven with a board handed in, not pinned:

- The two workflow picker copies render (`WorkflowPriorityPicker.test.tsx`,
  `WorkflowActionInputFixedPicker.priority.test.tsx`). `ticket-priority` is not in
  `DEDICATED_PICKER_KINDS`, so the list is the fallback `SearchableSelect`/`CustomSelect` under
  `<idPrefix>-literal-picker` — the same id the existing `WorkflowContractPicker.test.tsx` asserts
  on. A fixed board narrows the list; `{ $expr: … }` resolves as `dynamic`, which keeps every
  priority.
- Co-managed: shared work is admitted only from the **sponsor** side —
  `withCoManagedSharedPrincipal` denies when `actor.tenant === resource.tenant` — so the new DB
  suite drives the MSP technician, not the customer admin, with `board_scope` +
  `can_collaborate` and no escalation needed for an update.
- The service request editor renders with `./actions` mocked; the priority list only exists while
  the routing board uses the tenant's own priorities (an ITIL board shows Impact and Urgency), so
  the test asserts both shapes across a board switch.
- `CreateTicketFromAssetButton` and `TicketImportDialog` both depend on `t` inside an effect's
  dependency list: a `useTranslation` mock that returns a fresh object per render loops for ever
  and ends in an OOM worker crash. Both tests hold one stable translation object (the pattern
  `AssetContactDrawers.test.tsx` already uses). jsdom's `File` has no `Blob.text()`, which the
  import dialog calls, so the test defines it on the file it uploads.
- `packages/msp-composition/vitest.config.ts` needed `@alga-psa/tags/*` and `@enterprise/*`
  aliases (the same two the tickets package has) for the client tab's imports to resolve from
  source. The tickets lib barrel re-exports server-coupled modules that drag `auth` and
  `next-auth` into a browser test, so the tab's `@alga-psa/tickets/lib` import is partially mocked
  with the two real modules it uses (`ticket-columns`, `ticketStatusFilter`).
  `MspClientCrossFeatureProvider.hourBlocksInjection.test.tsx` fails in this package with or
  without that change (`@alga-psa/workflow-streams` has no built entry): pre-existing.
- F099: the CSV import dialog cannot see a row's board. It strips the `board` field when it builds
  the rows (`mapping.ticketField !== 'board'`, there since April 2026) and the mapping step does
  not offer the field, so the first round's per-row kind map always fell back to the selected
  board. Replaced by the rule for the selected board; the per-row rule stays in the utils, where
  the API and data-migration paths use it and where it is tested. Recorded in the PRD's deviations.

### One board create, the rest of it (PR gate, second pass, item 4)

The reviewer found three creates the first pass had left:

- **The Temporal worker's co-managed provisioning** (`ee/temporal-workflows/src/db/co-managed-provisioning-operations.ts`)
  inserted a "Service Desk" board itself, seeded its statuses and never set a default priority.
  It cannot import `@alga-psa/tickets`: that package's build is `nx:noop`, its exports point at a
  `dist` nothing produces, and the worker compiles the workspace sources it imports with `tsc`
  (which is why it has a script to copy the one `.cjs` file `@alga-psa/co-managed` ships). So the
  create core moved below both packages instead, to `shared/lib/tickets/boardCreateCore.ts`
  (`createBoardRecord`), which the worker already compiles. The ITIL standards setup and the
  "caller brought its own statuses" paths are injected by the tickets wrapper; an ITIL kind with
  no ITIL hook is refused, so a runtime that lacks the hook cannot make a half-built ITIL board.
  The worker's priorities insert moved *before* the board, because R7 reads them.
  `shared/lib/boardTicketDefaults.ts` already held the standards status seeding the tickets
  package had a second copy of; the copy is gone.
- **`TicketModel.findOrCreateBoard`** — no callers anywhere (grep over every file type, not only
  TS, and no registry names it).
- **The `createBoardFromEmail` chain** — the server action in
  `packages/integrations/.../emailActions.ts`, the `EmailService` method, the
  `shared/workflow/actions/emailWorkflowActions.ts` function and the two types. No callers, no
  workflow registration by name (`create_board_from_email` appears nowhere). Deleted, with its
  entry in `permissionCoveragePinned.ts`. The file `shared/services/emailService.ts` itself stays,
  as the plan's boundaries require; only the dead method went.

Pins that had to follow the code: `itilBoardLifecycleContract` (now reads the shared core, and
pins the worker's call and the absence of the deleted creates) and
`searchEventPublishing.contract` (BOARD_CREATED is published by the shared core).

### The three small things (PR gate, second pass, item 5)

- The `explicitClear` comment in `shared/lib/tickets/boardFieldRules.ts` claimed workflow
  `tickets.update_fields` can send "both halves empty". It cannot — neither that action's patch
  schema nor the REST ticket update carries `itil_impact`/`itil_urgency`. The comment now says
  what is true: the shape arrives through `TicketModel.updateTicket`, the funnel both use (T240).
- `findTicketPatchBoardFieldProblems` stays, with the reason in the PRD's deviations: it is F005
  (R5 at the patch level) and the delegate for PR #3880's public
  `findTicketUpdatePriorityBoardTypeProblem`, which this plan's non-goals keep. Deleting it would
  give that helper a second copy of the rule.
- The category migration journalled an `unflag` for a row that held a standard link without the
  flag, so `down()` set a flag that was never there; and step 3a could turn a flag *on* without
  journalling it at all. Now a flag change is journalled in whichever direction it happened —
  `unflag` and the new `flag` kind, with the CHECK constraint reconciled on every run rather than
  only at creation, because a database may already hold the journal from an earlier run. T245
  drives it and fails on the old migration (`expected true to be false`).

### The board editor in both themes (PR gate, second pass, item 6)

Done on the slot, headless, after three earlier attempts failed while the shared development
Postgres was answering every new connection with `FATAL: sorry, too many clients already` (it was
at 170 of 500 backends when it cleared; nothing was killed to make room). Sign-in needs the
re-fill loop the slot's form requires, and the theme has to be chosen through the app's own
`#theme-toggle` *after* each load: the saved preference is applied from the database on mount and
overrides a `localStorage` value set beforehand.

What the two screenshots of "Appearance & defaults" show, light and dark: the pin row, the board
preview card and the "Saved view" row share one container shape, one border token and the same
label/help typography; in dark the pin row's surface sits a step above the page exactly as its
sibling "Default board for client portal tickets" row does in the General section. Nothing in the
section stands out any more. The screenshots were taken outside the repository and removed with
the scratch script; the palette-baseline contract keeps the file honest from here.

### R9's subquery had to join main's Citus pin contract (2026-11-24)

Main added "pin predicate subqueries to tenant for Citus": every computed ticket-list resolver
builds its subquery scope with `tenantScope(subAlias, alias, tenant)`, which correlates the
subquery row to the outer row *and*, when the tenant is known, filters it by value — Citus cannot
route a subquery under `OR` that is only correlated. R9's helper
(`sameCategoryOrStandardCopy` in `shared/lib/ticketQuery/ticketQuerySchema.ts`) wrote its own
correlation by hand and took no tenant, so `category`, `category_id` and `subcategory_id` compiled
an unroutable subquery — and both production call sites do pass a tenant
(`optimizedTicketActions.ts` list query, `shared/lib/ticketChecklists/applyTemplates.ts` for
checklist apply rules). Fixed by threading the tenant into the three resolvers and scoping *both*
category rows (`__cself` and the joined `__ctarget`) through `tenantScope`. `tenantScope` is now a
hoisted function declaration placed with the R9 helpers, so the resolvers and the helpers share
one definition and the file's "no raw SQL outside the resolvers" contract still holds.

Two tests followed:

- `itilCategoryFilters.integration.test.ts` compiled its fragments *without* a tenant, which is
  not the form production runs. Both helpers now compile with the tenant bound and assert the
  correlated-only form gives the same rows, so every R9 case proves both forms against Postgres.
- The branch's whole-file alias scan in `optimizedTicketActions.tenantScopedAuth.contract.test.ts`
  looked for the literal text `__x.tenant = ` and so reported every alias main had moved into
  `tenantScope(...)` as unscoped. It now accepts either form: a `tenantScope('__x',` call or a
  correlation written out in place.

### Pins that followed the moved standard-status read (2026-11-24)

`ticketPeripheralTenantScoped.contract.test.ts` pinned the `standard_statuses` read and two
`statuses.columnInfo()` probes inside `packages/tickets/src/services/boardLifecycle.ts`. The "one
board create" commit moved the status seeding to `shared/lib/boardTicketDefaults.ts`, so the
contract now reads that module too, asserts the standard set is read in exactly one place, counts
one `columnInfo()` probe in each file, and holds the shared seeder to the same "no direct tenant
roots" rule as the lifecycle service.

`packages/onboarding/.../getOnboardingInitialData.test.ts` mocked `@alga-psa/types` with one
function. Onboarding's board insert now goes through the one create, which reaches the ticket
list-view schema, and that reads real constants (`TICKET_ASSIGNEE_ME`) out of that package, so the
file stopped collecting. The mock is partial (`importOriginal`) and all four cases assert what they
asserted before.

### Three main-side checks the card's own changes outgrew (2026-11-24)

A full run found three failures that are the card's doing and were in no list. All three are now
fixed; none of them changes a feature.

- **`shared/workflow/runtime/actions/__tests__/registerTicketActionPickerMetadata.test.ts`** pinned
  `tickets.create`'s `priority_id` as having no picker dependencies. R3 gave it `['board_id']`
  (`shared/workflow/runtime/actions/businessOperations/tickets.ts`), the same dependency the test
  already expects on `status_id`, `category_id` and `subcategory_id`, and both designer copies
  consume it (`WorkflowPriorityPicker.test.tsx` and the `ee/packages/workflows` copy, T173). The
  assertion now reads `['board_id']` and says why. `patch.priority_id` on `tickets.update_fields`
  is untouched: a patch names a ticket, not a board, and the designer has no ticket→board hop.

- **`packages/integrations/src/actions/email-actions/emailTenantScoped.contract.test.ts`** required
  a `tenantDb(trx, tenant).table('boards')` root in `emailActions.ts`. `createBoardFromEmail` was
  that file's only board root and the "one board create" work deleted it (callerless, PR gate
  second pass item 4). The table is off the list and the file is now pinned the other way — it must
  contain no `table('boards')` at all — so nothing can quietly grow a second board path there.

- **`packages/tickets/src/components/settings/BoardsSettings.tsx`** reached for
  `t('common.loading', { defaultValue: 'Loading...' })` while the board-type-switch summary loads.
  `common.loading` resolves in neither of the file's namespaces (`msp/settings`,
  `features/tickets`), so it rendered inline English in all ten locales — the very hole
  `server/src/test/unit/app/translationKeyResolution.test.ts` exists to catch, and one
  `npm run test:i18n` cannot see because a key missing from `en` too leaves the packs in parity.
  The dialog now has its own `ticketing.boards.dialog.changeBoardTypeLoading` in the nine real
  locales (glossary terms for "board": tablero/tableau/Board/bacheca/bord/tablica/quadro/tavla; the
  string has no second person, so `es` stays usted-safe), xx/yy regenerated with
  `scripts/generate-pseudo-locales.cjs`, and the key joined the dialog list in
  `itilBoardTypeSwitchContract.test.ts` so a locale cannot ship without it.

### Groups

All 16 commit groups are implemented; `features.json` and `tests.json` hold no
`implemented: false`. Groups 4, 5 and 6 reach production together (see Rollout) and are all on this
branch.

Final run: every ITIL suite together — 28 files, 302 tests — and `packages/tickets`
{actions, lib} 171 files, 1,462 tests.

## Commands

```bash
npm run build:shared
npx nx build tickets
cd server && npm run test:unit
cd server && npm run test:integration -- priorityBoardType itilBoardDeletionCleanup
grep -rn "LEVERAGE:" shared/lib/sla packages/sla/src
```

### Final consumer audit and sandbox handoff (2026-11-24)

The session began with uncommitted changes in nine product files plus a search-indexer test.
Those changes are now completed and covered; the already accepted groups were not reimplemented.
F141–F143 and T246–T251 record the extra consumers under their existing commit groups.

- R2: reference-data category import checks and locks its destination inside the transaction.
  ITIL and missing/foreign boards are refused; custom imports keep no standard link. Onboarding
  lists only custom targets. The action tests and wizard render test exercise both cases.
- R3: `applyPriorityKindFilter` in `shared/lib/tickets/boardFieldRules.ts` is the one SQL family
  predicate. The co-managed and webhook lookups had filtered custom priorities by `false` alone;
  they now include legacy null flags as the shared write check does. The connectionless query
  tests check the grouped predicate, tenant and item-type bindings; the existing database picker
  fixtures now include null flags. Those database tests were not rerun in this sandbox.
- R9: project ticket prefill/link selectors de-duplicate category options and match tickets through
  the aliases for both parent and child selections. Checklist settings de-duplicate parents and children, including translation of a
  saved predicate holding another board's copy; this changes its display identity, not its match.
  Render tests drive these components. The checklist evaluator stays in the shared query schema,
  where T117 already proves matching against tickets on both boards.
- Search: a standard category has one document keyed by its standard id. Both live loads and the
  crawl select the same representative. Existing reconciliation retires the old board-copy keys;
  deleting the representative refreshes its link to a surviving copy or removes the document.
  Custom categories keep their ids. Tests drive the indexer SQL, reconciliation and delete event.
- Portable exports now retain `standard_category_id`; the catalog/schema contract checks it.
- Guard: TypeScript syntax parsing replaces backward scanning of strings. It sees generic helpers,
  structural types, arbitrary helpers, object aliases, backtick literals and raw SQL. Temporal
  worker product code is scanned too. Non-query translation/section/collection calls are explicitly
  excluded. SQL-pattern search found the shared query schema's two category references; both are
  now in the inventory. Dynamic table roots in the reviewed models remain covered by their file's
  allow-list reason. Direct-write payload scanning retains its documented limit (literal payloads;
  F136 covers variables). Guard fixtures live in the worktree and remove themselves.

Migration order: main added `20261124000000_create_client_portal_notices.cjs`, so the old three
filenames no longer sorted after main. Renamed, with no body changes:

| Old filename | Current filename |
|---|---|
| `20261122120000_itil_categories_per_board.cjs` | `20261124120000_itil_categories_per_board.cjs` |
| `20261123090000_flag_itil_standard_sla_policy.cjs` | `20261124120100_flag_itil_standard_sla_policy.cjs` |
| `20261123093000_drop_board_itil_display_columns.cjs` | `20261124120200_drop_board_itil_display_columns.cjs` |

The migration test imports and current guide use the new names. Earlier run records above retain
what was actually executed. The review clone's old migration-history names must be reconciled by
the host before migrating/restarting it. No shared database or process was modified here.

Verification this round (targeted, not a substitute for CI):

- Reference-data import: 18 passed; project selectors: 14 passed across both files.
- Category indexer: 5 passed; existing search indexers: 41 passed; reconciliation: 8 passed;
  search subscriber: 23 passed; tenant-scope contract: 1 passed.
- Checklist settings: 1 passed; onboarding import dialogs: 6 passed; family SQL predicate: 2 passed.
- Portable schema contract: 5 passed; guard fixtures: 25 passed; permission and read-coverage
  contracts: 9 passed. SLA contract: 9 passed; cleanup contract: 5 passed; documentation: 5 passed.
- `npm run build:shared` passed with `NX_DAEMON=false` and worktree-local
  `NX_WORKSPACE_DATA_DIRECTORY` / `NX_CACHE_DIRECTORY`. The default cache location was outside
  this sandbox and refused its lock; no shared cache was changed.
- `npm run typecheck --workspace=@alga-psa/search` passed. It caught and fixed the inherited
  indexer's Knex projection types; the crawl now selects a named computed key for DISTINCT ON.
- `npm run test:i18n`: 81 passed. `npm run generate:artifacts`: no generated diff.
  `node scripts/ci/artifact-drift.mjs --no-generate`: clean.
- `migration-lint.mjs --files` over the three renamed migrations: 0 violations,
  21 annotations honoured, 0 stale. Explicit paths are needed until the host stages the renames.
- No full suite, production-build repeat or browser walkthrough was run: the operator assigned
  those checks to the pipeline, and the ledger records the earlier checks as accepted.

Remaining host work, not a claimed pass: initial remote main matched the branch's merged parent
`a0a3b89b3c`. The end-of-round remote check found `c8cc796b5d` (stopwatch logging; no new migration).
The shared object store already had that commit, but `git merge --no-edit origin/main` failed:
`cannot lock ref 'ORIG_HEAD' ... ORIG_HEAD.lock: Operation not permitted`. `git add` likewise failed
on `index.lock: Operation not permitted`. Git metadata is read-only in this sandbox and approval
is unavailable. No push was attempted. Mission Control must merge current main, commit this
worktree's changes, reconcile the slot's migration filenames and run the pipeline/slot checks.
No external container, database, worktree, stash or scheduled job was created.

Current guard inventory (table-name references, including aliases; counts describe code, not data):

| File | Reference lines | Reason |
|---|---|---|
| `packages/assets/src/actions/assetActions.ts` | 3498 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/client-portal/src/actions/client-portal-actions/client-project-details.ts` | 192 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/client-portal/src/actions/client-portal-actions/client-tickets.ts` | 294, 296, 413 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/clients/src/actions/clientPulseActions.ts` | 477 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/clients/src/actions/contact-actions/contactBentoActions.ts` | 97 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/co-managed/src/sharedTicketDetails.ts` | 44 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/co-managed/src/sharedWorkRead.ts` | 96 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/co-managed/src/slaPriorityMappings.ts` | 41, 42, 68, 71 | maps the other organisation’s priorities onto the MSP’s |
| `packages/co-managed/src/ticketEditing.ts` | 136, 140, 224, 235 | co-managed edit: checks the pair through the shared rule, then labels it |
| `packages/co-managed/src/ticketQueue.ts` | 187 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/co-managed/src/ticketSla.ts` | 267 | reads one named row to label it; the choice itself was made through the rules (the mapped MSP priority of a shared ticket) |
| `packages/documents/src/actions/kbArticleActions.ts` | 664, 665 | knowledge-base category picker: de-duplicated through the shared R9 helper |
| `packages/ee/src/services/documentAssistContextService.ts` | 34 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/integrations/src/actions/email-actions/ticketFieldOptionsActions.ts` | 145, 157, 283 | inbound-defaults options: narrowed by board through the shared rule |
| `packages/integrations/src/actions/integrations/rmmAlertRuleActions.ts` | 340 | RMM alert-rule options: narrowed by board through the shared rule |
| `packages/inventory/src/lib/ghostUsage.ts` | 152, 226, 361 | ghost-usage review filter: de-duplicated through the shared R9 helper |
| `packages/onboarding/src/actions/onboarding-actions/onboardingActions.ts` | 975, 988, 997, 1005, 1101, 1110, 1434, 1443 | onboarding wizard: seeds the tenant’s own priorities and categories |
| `packages/projects/src/actions/phaseTaskImportActions.ts` | 471 | project-task priorities (item_type project_task), not a board’s ticket priorities |
| `packages/projects/src/actions/projectTaskExportActions.ts` | 327 | project-task priorities (item_type project_task), not a board’s ticket priorities |
| `packages/reference-data/src/actions/priorityActions.ts` | 311 | priority CRUD: owns these rows |
| `packages/reference-data/src/actions/referenceDataActions.ts` | 54, 186, 537, 699 | reference-data CRUD and import: owns these rows |
| `packages/reference-data/src/models/priority.ts` | 13, 68 | priority CRUD with the public input whitelist |
| `packages/reporting/src/actions/helpdeskReportActions.ts` | 225 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/scheduling/src/actions/ticketLookupActions.ts` | 37 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/search/src/indexers/category.ts` | 65, 77, 95 | global search indexes one document per standard category (R9) |
| `packages/sla/src/actions/slaActions.ts` | 453, 527, 658 | reads one named row to label it; the choice itself was made through the rules (an SLA target’s priority) |
| `packages/sla/src/actions/slaReportingActions.ts` | 209, 411, 466 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/sla/src/services/escalationService.ts` | 464 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/sla/src/services/itilSlaService.ts` | 123 | maps the ITIL priorities onto the standard SLA targets |
| `packages/sla/src/services/slaNotificationService.ts` | 665 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/tickets/src/actions/optimizedTicketActions.ts` | 690, 702, 1429, 1433, 2750, 2762, 3077, 4334, 4338 | ticket feeds: categories through listCategoriesForBoard / standardCategoryFilterOptions, priorities filtered by the client helper |
| `packages/tickets/src/actions/ticketActions.ts` | 1005, 1006, 1007, 1611, 2143, 2145 | ticket feeds: display joins and the subcategory parent check beside prepareTicketFieldPatchOrThrow |
| `packages/tickets/src/actions/ticketCategoryActions.ts` | 122, 183, 215, 230, 273, 289, 309, 393, 396, 414, 423, 512, 560, 567, 575, 644, 653, 660, 698, 733, 873, 878, 915 | category CRUD on the web: owns these rows |
| `packages/tickets/src/actions/ticketExportActions.ts` | 214 | reads one named row to label it; the choice itself was made through the rules |
| `packages/tickets/src/actions/ticketImportActions.ts` | 254, 278, 542, 548, 572 | CSV import: creates the rows a column names, then resolves each row through the rules |
| `packages/tickets/src/lib/labelViewModelProvider.ts` | 65, 66 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/tickets/src/lib/ticketFieldReferences.ts` | 247 | the client-side half of the rules, delegating to the shared module |
| `packages/tickets/src/models/priority.ts` | 42, 64, 82, 108, 128 | tenant-explicit priority model; feeds are narrowed by the board client helper |
| `packages/tickets/src/models/ticket.ts` | 66 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/tickets/src/services/boardLifecycle.ts` | 646, 854, 870, 878, 882, 961, 1015 | board create/update/delete: owns a board’s default priority and its category set |
| `packages/tickets/src/services/itilStandardsService.ts` | 52, 63, 76, 124, 134, 241, 264, 285 | seeds the standard priorities and each ITIL board’s category set |
| `packages/user-activities/src/actions/activityAggregationActions.ts` | 702, 990 | display join: labels a row that was already chosen; offers no list to choose from |
| `packages/user-activities/src/actions/activityStatusActions.ts` | 446, 466 | reads one named row to label it; the choice itself was made through the rules; the ticket write beside it goes through prepareTicketFieldPatch |
| `server/src/app/api/v1/tickets/categories/route.ts` | 56 | REST category list: narrows by board through the shared rule |
| `server/src/app/api/v1/tickets/priorities/route.ts` | 58 | REST priority list: narrows by board through the shared rule |
| `server/src/lib/actions/inboundWebhookLookups.ts` | 136, 158 | webhook mapping lookups: narrowed by board through the shared rule |
| `server/src/lib/api/services/CategoryService.ts` | 68, 921, 996, 1020 | category CRUD over REST: owns these rows |
| `server/src/lib/api/services/PriorityService.ts` | 12 | read-only REST priority catalog; no board context (board picker uses the ticket route) |
| `server/src/lib/api/services/ProjectService.ts` | 1819 | display join: labels a row that was already chosen; offers no list to choose from |
| `server/src/lib/api/services/TicketService.ts` | 756, 779, 780, 1010, 1011, 1012, 3597, 3603, 3799, 3830 | display join: labels a row that was already chosen; offers no list to choose from; its writes go through prepareTicketFieldPatch |
| `server/src/lib/eventBus/subscribers/internalNotificationSubscriber.ts` | 477, 678, 1000, 1004 | reads one named row to label it; the choice itself was made through the rules (the old and new priority names in a notification) |
| `server/src/lib/eventBus/subscribers/slaNotificationSubscriber.ts` | 62 | display join: labels a row that was already chosen; offers no list to choose from |
| `server/src/lib/eventBus/subscribers/ticketEmailSubscriber.ts` | 366, 369, 370, 1065, 1096 | reads one named row to label it; the choice itself was made through the rules (the email payload’s priority and category names) |
| `server/src/lib/eventBus/subscribers/webhook/webhookProjectPayload.ts` | 385 | display join: labels a row that was already chosen; offers no list to choose from |
| `server/src/lib/eventBus/subscribers/webhook/webhookTicketPayload.ts` | 359 | display join: labels a row that was already chosen; offers no list to choose from |
| `server/src/lib/migrations/AmpExportService.ts` | 250, 253 | display join: labels a row that was already chosen; offers no list to choose from (an export of existing tickets) |
| `server/src/lib/migrations/MigrationPlanner.ts` | 230 | validates configured migration priority names before import |
| `server/src/lib/migrations/migrationActions.ts` | 126 | data migration: maps a source system’s names onto the tenant’s rows |
| `shared/lib/ticketActivity/curatedTicketDiff.ts` | 214, 221 | reads one named row to label it; the choice itself was made through the rules |
| `shared/lib/ticketQuery/ticketQuerySchema.ts` | 279 | standard-aware category predicates shared by lists, saved views and checklist rules (R9) |
| `shared/lib/tickets/boardCreateCore.ts` | 103 | the one board create: owns a board’s default priority (R7) and asks the rules for the rest |
| `shared/lib/tickets/boardFieldRules.ts` | 104, 116, 179, 224, 283, 521 | the rules |
| `shared/models/ticketModel.ts` | 843, 2103 | the create/update funnel: resolves the fields through the rules first |
| `shared/rmm/alerts/ticketCreator.ts` | 237 | alert writer: resolves its fields through the rules first |
| `shared/services/emailService.ts` | 408, 552 | not a production path (one integration test uses it); out of scope by the plan |
| `shared/workflow/runtime/actions/businessOperations/assetMaintenance.ts` | 214 | maintenance ticket: checks the pair through the rules first |
| `shared/workflow/runtime/actions/businessOperations/tickets.ts` | 848, 1631, 1632, 1633 | workflow update: the row must exist before the model applies the rules |
| `ee/server/src/lib/actions/integrations/huntressActions.ts` | 150, 494, 498 | Huntress mapping options: narrowed by board through the shared rule |
| `ee/server/src/services/smartSearch/entities/project.ts` | 207 | display join: labels a row that was already chosen; offers no list to choose from |
| `ee/server/src/services/smartSearch/entities/ticket.ts` | 122 | display join: labels a row that was already chosen; offers no list to choose from |
| `ee/packages/microsoft-teams/src/lib/teams/teamsPsaData.ts` | 84 | display join: labels a row that was already chosen; offers no list to choose from |
| `ee/temporal-workflows/src/db/co-managed-provisioning-operations.ts` | 35 | seeds custom priorities before invoking the shared board create |
| `ee/temporal-workflows/src/db/product-upgrade-operations.ts` | 571 | tops up SLA targets from tenant ITIL priorities during product upgrade |

The scan reviewed 73 files and 200 literal references. `--inventory` reproduces the list.

Final remote observation: main moved once more to `6d90b69e1f` while the handoff notes were being
written. That object is not available in the local Git store (`git show`: `bad object`), and fetch
cannot update read-only Git metadata. The host must fetch/merge that or newer main and repeat the
migration-order check; the order above is verified through `c8cc796b5d`, not through the unfetched
head. The three renamed bodies were compared byte-for-byte with HEAD and are unchanged.

### T180 stale assertion follow-up (2026-11-24)

Confirmed the reported regression before editing: the priority-picker contract failed only T180;
the shared SQL predicate's two cases and the client helper's fourteen cases passed. The webhook
lookup now calls `applyPriorityKindFilter(query, boardFieldKind(priorityBoard.priority_type))`
at `server/src/lib/actions/inboundWebhookLookups.ts:141`, but T180 still required the removed
inline boolean equality. Updated that wiring assertion, retaining the shared helper unchanged.
No feature description, decision or implementation flag changes.

`shared/lib/tickets/boardFieldRules.priorityKind.test.ts` calls the real helper and compiles its
Knex query: ITIL requires `true`; custom accepts `false OR NULL` inside parentheses, after the
tenant and ticket item predicates. Both cases check bindings and that the same query builder is
returned. The existing database-backed webhook test also includes a legacy NULL custom priority;
the prior pipeline run passed it. This round does not claim a new database-backed run.

Checks run from `server/`:

```sh
../node_modules/.bin/vitest run \
  src/test/unit/itilPriorityPickersContract.test.ts \
  ../shared/lib/tickets/boardFieldRules.priorityKind.test.ts \
  ../packages/tickets/src/lib/boardDefaultPriority.test.ts \
  src/test/unit/itilBoardFieldRulesGuard.test.ts \
  src/test/unit/product/permissionCoverage.contract.test.ts \
  src/test/unit/product/readAuthorizationCoverage.contract.test.ts
```

All 59 tests passed across six files. Also passed: `npm run guard:ticket-board-field-rules`,
`npm run lint:migrations` (zero violations, 21 annotations honoured, none stale),
`node scripts/ci/artifact-drift.mjs --no-generate`, `npm run test:i18n` (81 tests, all ten locale
packs valid, no new unwired components), and `git diff --check`. Pseudo-locale regeneration left
no changes. The three ITIL migrations still sort after main's last migration,
`20261124000000_create_client_portal_notices.cjs`.

Remote main was `07a0034db9` at both the initial and final check, with 16 commits not in this
branch. `git merge --no-edit origin/main` failed creating `ORIG_HEAD.lock` with
`Operation not permitted`. Staging the fix for the requested commit likewise failed creating
`index.lock` with `Operation not permitted`. The sandbox makes the shared Git metadata read-only;
approval is unavailable. The host must merge main and commit the two-file test/documentation fix.
No push, shared-infrastructure action, external resource, stash or background agent was used.

This test-only follow-up needs no application rebuild or browser load. Full-suite, database,
production-build and interactive checks remain with the pipeline per the current operator scope.
The earlier slot synchronization/migration-history handoff still belongs to the host. The PR
Testing section can use this run record after the host commit; no external PR edit was made from
this repository-only session.

### Onboarding Current Categories browser regression (2026-11-24)

Read the four plan files and retained the accepted groups. Confirmed the affected data flow:
`getTenantTicketingData` in `packages/onboarding/src/actions/onboarding-actions/onboardingActions.ts:1434`
already returns the full category rows, including `standard_category_id`. The Current Categories
table in `packages/onboarding/src/components/steps/TicketingConfigStep.tsx` only de-duplicated by
`category_id`, so each board-owned standard copy survived. This was a missing D10 consumer, not a
different rule or a migration problem.

The component now derives its display list with the existing
`shared/lib/tickets/standardCategoryFilterOptions.ts` helper, after its row-id de-duplication.
The count uses that same list. The helper keeps custom rows separate and translates child-parent
links to the retained representative, including partial standard sets. The wizard's original
board-owned rows remain intact for its import, add and delete paths. No new strings, schema,
shared-module implementation or query changes were needed.

F142 now names this consumer; T252 records the three render cases in
`server/src/test/unit/onboarding/ticketingConfigStepImportDialogs.test.tsx`. All three failed on
the original component (duplicate parents/children and wrong row counts), then passed with the
fix. The six pre-existing cases still pass. The PRD records this extension of D10. All 143 feature
and 252 test entries retain their commit groups and have `implemented: true`; that accounting is
not a claim that the full acceptance suite was rerun here.

Testing for this round (also the proposed PR Testing update):

```sh
cd server
../node_modules/.bin/vitest run src/test/unit/onboarding/ticketingConfigStepImportDialogs.test.tsx
../node_modules/.bin/vitest run \
  src/test/unit/itilPriorityPickersContract.test.ts \
  ../shared/lib/tickets/boardFieldRules.priorityKind.test.ts \
  ../packages/tickets/src/lib/boardDefaultPriority.test.ts \
  src/test/unit/itilBoardFieldRulesGuard.test.ts \
  src/test/unit/product/permissionCoverage.contract.test.ts \
  src/test/unit/product/readAuthorizationCoverage.contract.test.ts
```

Results: onboarding 9/9; the six focused rule, guard and authorization suites 59/59. Also passed:
`npm run guard:ticket-board-field-rules`, `npm run lint:migrations` (zero violations, 21 honoured
annotations, none stale), `node scripts/ci/artifact-drift.mjs --no-generate`, `npm run test:i18n`
(81/81, all locale checks clean), and `git diff --check`. Pseudo-locale regeneration produced no
diff. No API/schema/shared-module changes require artifact regeneration or `build:shared`.

Main synchronization is still blocked: `git fetch origin main` succeeded, but `git merge
--no-edit origin/main` failed creating the worktree's `ORIG_HEAD.lock` with `Operation not
permitted`. Remote main was `0bfe5f7a79` at both checks, with 21 commits not in this branch; none
adds a migration after main's `20261124000000_create_client_portal_notices.cjs`. The three ITIL
migrations still sort after it. The sandbox's shared Git metadata is read-only. The host must
merge main and perform the resulting slot synchronization; no shared infrastructure was touched.

No browser walkthrough, full test suite, database suite or production-build rerun was performed:
the current instructions assign those to the pipeline. No external resource, stash, background
agent or scheduled work was created. The external PR body was not edited under repository-only
scope; its Testing section can use the exact results above without claiming a fresh browser pass.

The requested commit was attempted as `fix: group onboarding standard categories`; `git add`
failed creating `index.lock` with `Operation not permitted`, so the commit command could not run.
The six-file implementation/test/plan diff is left for Mission Control's host commit. No push
was attempted.

### SLA tracking browser failure investigation (2026-11-24)

Kept the accepted groups and previous review fixes. T180 already calls the shared family helper;
its contract and the false-or-NULL custom-priority tests passed again. The new browser finding is
about starting a ticket's SLA, not assigning a policy to a newly created board.

Confirmed the current path: `server/src/lib/eventBus/subscribers/slaSubscriber.ts` registers
`TICKET_CREATED`, reads the stored ticket, calls `startSlaForTicket` inside `withTransaction`,
registers the real-deadline stage event after commit, then dispatches backend actions. The service
in `packages/sla/src/services/slaService.ts` resolves client, board, then default policy as before.
No resolution order, board policy, existing ticket or migration was changed.

**Evidence from this worktree's existing log, without querying shared infrastructure:** the
process serving port 3115 writes `.mc-dev.log`; its database configuration names this slot's clone.
The log records successful SLA subscriber registration and successful global ticket-created
publications. It also records later subscriber deliveries failing with `Ticket not found for
TICKET_CREATED`. The Redis configuration in that same log uses the defaults `alga-psa:`,
`event-stream:` and `event-processors`, with no slot namespace. Separate cloned databases using
those same Redis streams/groups can consume one another's events. That is a plausible explanation,
not proof of which process consumed the reported browser tickets. The failed delivery IDs have no
corresponding ticket-detail URL in this local log. No tenant identifiers, event payloads or auth
logs have been copied into repository evidence.

**A separate defect reproduced and fixed (F144, T253):** when `startSlaForTicket` returned
`success: false`, the subscriber logged it but resolved its transaction and handler. The bus could
mark that delivery complete, leaving the ticket without tracking and with no retry. Both new
failure cases failed before the fix (`promise resolved "undefined" instead of rejecting`). The
subscriber now throws the service error, or `startSlaForTicket failed` if none was supplied. This
exits the transaction through rollback and leaves recovery to the existing event bus/inbound
delivery machinery. The same log-and-return branch exists at the operator's baseline
`0dcabca5e4`; it was not introduced by an earlier round of this card. It is fixed here because it
can leave the same untracked-ticket outcome. The slot log does not show that branch causing the
reported failure, so this change is not presented as a verified browser fix.

The subscriber suite also distinguishes a successful no-policy lookup from a failure, and T254
drives the actual SLA stage builder/publisher with a returned deadline. It asserts the stored
board, priority and creation time passed to the service; no stage or timer work before transaction
completion; and stage publication followed by backend dispatch. DB/service and transaction
boundaries are mocked in this unit suite. It does not replace a database or browser acceptance run.

Testing for this round (also the proposed PR Testing update), from `server/`:

```sh
../node_modules/.bin/vitest run \
  src/test/unit/sla/slaSubscriber.test.ts \
  ../shared/services/tickets/__tests__/ticketSlaStageEvents.test.ts \
  ../packages/sla/src/services/__tests__/slaCeLifecycle.test.ts \
  ../packages/sla/src/services/__tests__/slaBackendIntegration.test.ts \
  ../packages/sla/src/services/__tests__/slaBackendSignals.test.ts \
  ../packages/sla/src/services/__tests__/slaLock.test.ts
../node_modules/.bin/vitest run \
  src/test/unit/itilPriorityPickersContract.test.ts \
  ../shared/lib/tickets/boardFieldRules.priorityKind.test.ts \
  ../packages/tickets/src/lib/boardDefaultPriority.test.ts \
  src/test/unit/itilBoardFieldRulesGuard.test.ts \
  src/test/unit/product/permissionCoverage.contract.test.ts \
  src/test/unit/product/readAuthorizationCoverage.contract.test.ts \
  ../packages/event-bus/src/index.pending.test.ts
../node_modules/.bin/vitest run ../packages/event-bus/src/index.poison.test.ts
```

Results: 41/41 SLA tests, 60/60 rule/guard/authorization/recovery tests, and 2/2 poison-message
tests (including a failed handler's redelivery without repeating successful siblings). Also
passed: `npm run test:i18n` (81/81 plus locale audits), `npm run guard:ticket-board-field-rules`,
`npm run lint:migrations` (zero violations, 21 annotations honoured),
`node scripts/ci/artifact-drift.mjs --no-generate`, and `git diff --check`. No generated files
changed. No shared-module implementation or API schema changed, so no shared build or API
regeneration is needed for this diff. All 144 feature and 254 test entries retain their commit
groups and implemented flags; these are implementation records, not a fresh acceptance pass.

**Still blocked:** remote main remains `0bfe5f7a79`, with 21 commits absent from this branch.
`git fetch origin main` failed writing `FETCH_HEAD`, and `git merge --no-edit origin/main` failed
creating `ORIG_HEAD.lock`, both with `Operation not permitted`. Git metadata is read-only in this
sandbox; host merge and resulting slot install/build/migration/restart remain outstanding. The
existing three ITIL migrations still follow the last migration in the available main ref.
The final remote check returned the same main revision. The requested commit,
`fix: retry failed ticket SLA initialization`, was attempted with the required message format;
`git add` failed creating `index.lock` with `Operation not permitted`, so no commit was created.
The six-file diff remains for Mission Control's host commit; nothing was pushed.

No shared Redis/Postgres commands, production actions, browser walkthrough, background agents,
scheduled follow-ups, stashes, containers or databases were used or created. The latest scope
assigns the full suites and browser check to the pipeline, so those and the production-build
check were not repeated. Isolating the slot's event delivery and reproducing ticket SLA tracking
on the running application remain required before the browser finding can be closed. The PR body
was not edited externally under the repository-only scope; the Testing section above is ready for
that update without claiming a pass the evidence does not support.

### Retry round — event connection recovery (2026-11-24)

Read all four plan files and preserved the accepted groups and review fixes, including T180's
shared family predicate and the earlier failed-SLA-start rollback. The remaining browser finding
is still not closed. No policy lookup, board assignment or ticket data was changed in this round.

The worktree's existing `.mc-dev.log` additionally records exhausted Redis connection attempts
followed by repeated `Max reconnection attempts reached` failures in the event-consumer loop.
The current code confirms a separate recovery defect: `packages/event-bus/src/eventBus.ts`
`getClient()` cached the promise before `connect()` finished but never cleared it on rejection.
Once a replacement connection failed, every loop iteration reused that rejected promise. Backoff
therefore never opened another connection, even if Redis subsequently recovered. Failure during
secret lookup, before constructing a client, had the same effect.

F145/T255 fix this at connection acquisition: release a failed attempt and its connection state,
retain the shared pending promise for concurrent callers, and leave a newer bus untouched if the
old attempt rejects after close. The consumer still uses its existing backoff. The new
`packages/event-bus/src/eventBus.connectionRecovery.test.ts` drives the public API with mocked
Redis and a ticket-created event; no database or Redis service is contacted. Three regression
cases failed before the fix (both initialization retries reused the original error; the consumer
never opened a third connection), then passed. A fourth case checks that late rejection cannot
mark the replacement bus disconnected. The event test checks delivery and acknowledgement,
including the schema's added defaults, rather than assuming the raw payload is unchanged.

This is a demonstrated connection-recovery defect, not proof of what consumed the two browser
tickets. The slot log also records successful SLA starts and stage-entered publications for other
deliveries, as well as the previously recorded unscoped Redis configuration. No shared-service
inspection, configuration change or replay was performed. A single GET of the permitted slot's
sign-in route returned 200; no browser walkthrough or ticket creation was performed.

Testing for this round (ready for the PR Testing section), from `server/`:

```sh
../node_modules/.bin/vitest run \
  ../packages/event-bus/src/eventBus.connectionRecovery.test.ts \
  ../packages/event-bus/src/eventBus.redisAuth.test.ts \
  ../packages/event-bus/src/index.hardTimeout.test.ts \
  ../packages/event-bus/src/eventBus.nogroup.test.ts \
  ../packages/event-bus/src/index.pending.test.ts \
  ../packages/event-bus/src/index.poison.test.ts \
  ../packages/event-bus/src/eventBus.requestCompletion.test.ts \
  ../packages/event-bus/src/testing/isolatedEventBusModules.test.ts \
  src/test/unit/sla/slaSubscriber.test.ts \
  ../shared/services/tickets/__tests__/ticketSlaStageEvents.test.ts
../node_modules/.bin/vitest run \
  src/test/unit/itilPriorityPickersContract.test.ts \
  ../shared/lib/tickets/boardFieldRules.priorityKind.test.ts \
  ../packages/tickets/src/lib/boardDefaultPriority.test.ts \
  src/test/unit/itilBoardFieldRulesGuard.test.ts \
  src/test/unit/product/permissionCoverage.contract.test.ts \
  src/test/unit/product/readAuthorizationCoverage.contract.test.ts
```

Results: 33/33 event-bus/SLA tests and 59/59 priority/guard/authorization tests. The latter run
also included the then-three connection-recovery cases; the final ten-file run above includes
all four against the finished code. `npm run typecheck --workspace=@alga-psa/event-bus` and
`npm run build --workspace=@alga-psa/event-bus` passed. Also passed: `npm run test:i18n` (81/81
and locale audits), `npm run guard:ticket-board-field-rules`, `npm run lint:migrations`
(zero violations, 21 annotations honoured, none stale),
`node scripts/ci/artifact-drift.mjs --no-generate`, and `git diff --check`. No schema, generated
artifact or shared-module implementation changed; artifact regeneration and `build:shared` are
not needed for this diff. F145/T255 retain the `sla` commit group; all 145 features and 255 test
entries have their commit groups and implemented flags. This is implementation accounting,
not a new pass of the full acceptance suite.

Main synchronization remains blocked by read-only Git metadata. Initial remote main was
`0bfe5f7a79`; the final remote check returned `432b0ed622`. Both fetch and merge were attempted:
fetch cannot write `FETCH_HEAD`, and merge cannot create `ORIG_HEAD.lock`, each with
`Operation not permitted`. The three ITIL migrations still follow the latest migration in the
available local main ref (`20261124000000_create_client_portal_notices.cjs`); this does not claim
to check an unfetched main. Host merge and its dependent install/build/migration/restart remain
outstanding. The changed event-bus package was built here, but the running process was not
restarted onto a merged branch.

No external resources, stashes, agents or scheduled work were created; no push or production
action was attempted. Full/database suites, production-build checks and interactive acceptance
remain assigned to the pipeline by the latest instructions. The PR body was not edited outside
the repository; the exact results above are prepared for its Testing update. In particular, the
original SLA browser failure and real-SLA stage acceptance must not be reported as passing.

The requested commit was attempted as `fix: recover failed event bus connections`, with the
required body and closing. `git add` failed creating `index.lock` with `Operation not permitted`,
so the commit could not run. The six-file implementation/test/plan diff is ready for Mission
Control's host commit; nothing was pushed.

### Review corrections — category compatibility (2026-11-24)

Read all four plan files before changing code. The latest review's named paths still held;
accepted earlier groups, T180's NULL-aware family helper, assessment clearing, flag reversal,
board-creator registration and event-bus recovery were preserved. No decisions D1–D10 changed.

Corrections made in this round:

- F028/F037: the category migration journals every mapped original identity before making copies
  or clearing links, including ids used only by boardless settings. Reruns do not duplicate these
  identities or create them for inserted copies. Translation and the standard-category query
  predicate consult the tenant-scoped retained journal. An old fixed workflow selection, an
  all-board view or a boardless checklist rule therefore still identifies each board's copy.
- F028: migration of checklist rules now includes executable version-1 `where` JSON, not only
  legacy columns. Singleton positive board constraints scope nested predicates; OR branches can
  each carry their own board. Unscoped/other-board branches stay unchanged. `down()` uses the
  same traversal with the journal's reversed pairs. The existing PostgreSQL integration fixture
  now includes `where`/`where_version` and checks the restored executable predicate.
- F146: Ghost Usage's common report/classification query and both KB article-list actions use
  the shared standard-category SQL predicate, matching their grouped options. Tests exercise
  parent/child selections, counts, candidates, article pagination, custom ids and tenant boundaries.
- F077/F081/F085/F091: TicketModel create applies translation/fallback before business validation;
  update removes the preceding duplicate category check and uses the shared prepared patch.
  Co-managed admission translates before its ownership check/lock and sends the normalized
  patch to the canonical callback. The original request/hash is retained for retries; an
  equivalent translated parent does not unnecessarily clear the existing child. Other MSP
  update paths already prepare before their later validation; asset maintenance already translates.
- F111/T194: onboarding inserts manual priorities before shared board creation. Its real create
  result and BOARD_CREATED payload immediately contain the same default as settings creation.
- F121/T205: the no-custom-priorities lifecycle error carries a message key through board actions
  to the existing localization boundary. Every locale and generated pseudo-locale includes it.
  The action test checks actual Spanish translation; the rendered switch dialog shows the error
  and retains the board's kind. Spanish uses usted.

The shared SQL predicate is exported from its existing registered module; no new shared module
entry is needed. Guard allow-list reasons for the predicate, Ghost Usage and KB now describe
matching as well as grouping. The guard inventory remains 200 reads in 73 product files.

Added behavioral suites:

- `server/migrations/__tests__/itilCategoryCompatibility.test.ts`: actual migration data functions,
  retained identities, rerun idempotence, runtime translation, executable scoped predicate migration
  and reversal, and the real checklist evaluator matching an old boardless selection on both boards.
- `shared/models/__tests__/ticketModel.categoryNormalization.test.ts`: real create/update paths,
  standard subcategory translation with an existing equivalent parent, fallback clearing an
  incompatible pair while creating the ticket, and interactive refusal.
- `packages/co-managed/src/ticketEditing.categoryTranslation.test.ts`: translated canonical
  callback, unchanged original request, receipt replay, custom-category refusal and child retention.
- `packages/inventory/src/lib/ghostUsage.standardCategories.test.ts` and
  `packages/documents/tests/kbArticleStandardCategories.test.ts`: actual option/query consumers.
- `server/src/test/unit/onboarding/onboardingTicketPriorityOrder.test.ts`: the real wizard and
  shared create core with an initially empty priority catalog, compared with settings creation.

`shared/test-utils/itilSqliteKnex.ts` supplies connectionless, in-memory SQL for these focused
regressions. It runs real Knex PostgreSQL DML through Node 22's SQLite, translating only the
portable bindings/casts used here. It does not simulate PostgreSQL DDL, Citus, row locks or
transaction isolation. Those remain the responsibility of the existing database suites. The
migration tests load actual internal functions without adding production test exports. No
external database, container, resource, agent, stash or scheduled work was created.

Verification performed from `server/` with `../node_modules/.bin/vitest run`:

- Eight new/modified regression suites: 48/48 passed. After adding the third co-managed case,
  that suite passed 3/3. The final migration suite, including the real checklist evaluator, passed 3/3.
- Sixteen existing rule/contract suites: 143/143 passed, covering board rules, priority pickers
  (including T180), create/update writers, lifecycle/switch, SLA, Impact/Urgency, docs, cleanup,
  pinned permission/read coverage, inbound-default location cases, ticket query/filter predicates
  and NULL priority families.
- Eight adjacent suites: 41/41 passed (switch rendering/locales, model status clocks, board status
  validation, model validation, onboarding progress/tenant scoping and KB tenant scoping).
- Final four-suite run: 38/38 passed (co-managed, guard fixtures, docs and switch locale coverage).
  The optimized-action tenant-scoping contract also passed 11/11. These runs overlap; their
  counts are not a unique test total and are not presented as the full test suite.

Also passed: `npm run test:i18n` (81 tests and locale audits); inventory and onboarding workspace
`typecheck`; `npm run build:shared` with `NX_DAEMON=false` and worktree-local NX cache/workspace
paths; `npm run guard:ticket-board-field-rules`; `npm run lint:migrations` (zero violations,
22 allowed annotations, none stale); `npm run generate:artifacts` (OpenAPI, MCP/chat and pseudo
locales); and `git diff --check`. The artifact-drift check against committed HEAD reports exactly
the two intentionally changed pseudo-locale settings files, pending the commit; it is not a pass.
No OpenAPI or MCP/chat output changed. Features/tests now contain 146/261 implemented entries,
all retaining their commit groups. The four plan files and the ITIL guide describe these fixes.

Main synchronization: early fetch attempts could not write FETCH_HEAD. The final fetch succeeded
and updated origin/main to `329e63f4c21458a074f7cfa51481d17251040926` (35 commits absent from HEAD).
Merge still fails creating `ORIG_HEAD.lock` with `Operation not permitted`. The three ITIL
migrations sort after fetched main's latest `20261124000000_create_client_portal_notices.cjs`;
migration lint and the guard were rerun after that fetch. This is not a merged-branch verification.

Per the latest pipeline boundaries, no full/database suite, production server build/start,
slot migration/restart, browser walkthrough or external PR edit was performed. Host merge and
post-merge slot synchronization remain outstanding. The prior real-SLA browser failure is still
unresolved evidence, not a passing result; these category tests do not prove SLA delivery. The
results above are the repository-local Testing update for the host's PR body. Acceptance remains
not passed until the merge and deferred environment checks complete.

The requested commit was attempted as `fix: preserve ITIL category compatibility`, with the
required body and Wonderland closing. `git add` failed creating `index.lock` with
`Operation not permitted`, so no commit was created. The implementation, behavioral tests,
translations and plan updates remain in the worktree for Mission Control's host commit. No push
was attempted. The temporary worktree-local NX build cache was removed.

### Review corrections on mc15 (2026-11-24)

Read all four plan files and confirmed the review's paths against committed HEAD before editing.
The original sixteen groups remain implemented; this round corrects the eight reported behavioral
exceptions. No decision D1–D10 changed.

- **Category mutation (F048/T262):** `updateCategory` projects name, display order and board.
  Standard identity, flags, tenant, id and parent cannot be mass-assigned. A protected-fields-only
  patch is a no-op. The regression calls the actual action with authenticated mocks and real SQL.
- **Template/recurring validation (F056/F081/T081):** `findTicketFieldReferenceProblems` translates
  standard parent/child ids before ownership validation without mutating the stored template.
  Removed T081's contrary expectation. The connectionless regression saves through the recurring
  action and calls `instantiateTicketTemplate`, using real normalization at its persistence seam.
  `recurringTicketTemplates.integration.test.ts` now also saves through template/schedule actions
  and drives the full generator, asserting the occurrence and destination parent/child ids. That
  PostgreSQL case is written but was not executed in this round.
- **Recurring migration (F027/T263):** `repointRecurringOverrides` resolves template → definition
  override → client override; legacy columns are the fallback only without a template. Both up
  and down use this resolution. `itilCategoryCompatibility.test.ts` executes the actual data phases
  for inherited and overridden boards, untouched custom/foreign-tenant values, journal and reversal.
  No ticket priority, assessment, board SLA or unrelated migration behavior changed.
- **Board events (F103/F110/T264):** create/update and standalone type-switch events register
  through `registerAfterCommit` with the final-row payload. REST already owns its transaction
  through mutationTransaction/withTransaction. Temporal provisioning's raw transaction now uses
  the hook-flushing wrapper too. Existing action harnesses and onboarding/lifecycle tests model
  that boundary. The regression executes commit and rollback with the real wrapper and hooks.
  The SQLite fixture now supports Knex transaction clients; it does not prove PostgreSQL isolation.
- **Switch summary (F117/T265):** schedules resolve template/definition/client fields and count
  once if any effective variant on the board will not fit. Queries remain tenant scoped. SLA
  targets use applyPriorityKindFilter's optional qualified-column argument, include false/NULL
  custom flags and exclude project-task priorities. The count helper also uses that predicate.
- **Localization (F016/F019/T266–T267):** inbound-default create/update preserve messageParams
  through the error class into actionError. Shared category and missing/non-ticket-priority refusals
  have keys in every real locale, with regenerated pseudo-locales. Behavioral tests drive actual
  actions/shared rules, ticketActionErrorFrom and localizeActionError with Spanish data and i18next.

The PRD records these corrections. F027/F048/F110 descriptions are clarified; T262–T267 are added
under their owning groups. All 146 features and 267 tests retain commitGroup and implemented=true.
These flags describe code/test availability, not a claim that the pending runtime gates pass.

Verification (focused work, no full repository suite or CI watching):

- `cd server && npx vitest run src/test/unit/itil
  src/test/unit/onboarding/onboardingTicketPriorityOrder.test.ts
  ../shared/lib/tickets/boardFieldRules.priorityKind.test.ts --maxWorkers=1 --coverage.enabled=false`:
  **19 files / 132 passed**, including T180, guard fixtures, SLA contracts, docs and OpenAPI.
- Final rerun of `itilReviewCategoryMutations`, `itilReviewBoardLifecycle`,
  `itilReviewLocalizedErrors`, and migration `itilCategoryCompatibility`: **4 files / 23 passed**,
  including two localization cases added after the preceding run.
- Compatibility run: **11 files / 64 passed**, including permission/read coverage, co-managed
  provisioning idempotency, template instantiation, inbound-default authz/delete, family predicate
  and guard fixtures. Board mutation/portal/co-managed guards also passed (28/4/4 tests), as did
  all 9 inbound-default location cases.
- `npm run test:i18n`: **81 passed**, with parity, glossary, templates and untranslated-component
  audits green. Spanish introduces no second-person form.
- `npm run build:shared` passed with NX_DAEMON=false and worktree-local NX data/cache directories.
  `npm run typecheck --workspace=@alga-psa/tickets`, integrations and co-managed all passed.
- Board-field guard passed. Migration lint over the three card migrations: **0 violations**, 22
  annotations honored, none stale. They still sort after available origin/main's latest migration,
  `20261124000000_create_client_portal_notices.cjs`, in the required order.
- `npm run generate:artifacts` completed. OpenAPI and MCP/chat registries have no diff. Artifact
  drift reports only the two expected, uncommitted pseudo-locale files; include them in the host
  commit with their source strings. `git diff --check` passed.

Host/pipeline work remains; the card is **not passed**:

- `git merge origin/main` failed before mutation: `update_ref failed for ref 'ORIG_HEAD'` /
  `ORIG_HEAD.lock: Operation not permitted`. Metadata is outside the writable worktree. The final
  remote check still returns `329e63f4c2`, with 35 commits absent from HEAD. Host must merge (not
  rebase), resolve conflicts and repeat affected checks. Staging/commit outcome is recorded below.
- Slot install/rebuild/migration/restart after that merge remains host work. No shared PostgreSQL,
  Redis, container, slot process or production state was changed. No database connection attempt
  was made or claimed to have failed here. PostgreSQL/Citus and the full second-board surface suite
  remain pipeline checks; connectionless regressions are not substitutes.
- Real-SLA tracking remains unisolated and unverified; no cause is invented. Accepted production-build,
  board-switch/assessment and theme checks were not reopened. No browser walkthrough was repeated.
- External PR text was not changed under repository-only scope. The verified commands/results above
  provide the Testing update for the host, with the pending database/runtime checks explicitly named.

No agent, scheduled follow-up, stash, external database or container was created; nothing was pushed.
Temporary logs and the worktree-local build cache are removed before handoff.

Staging failed with `git add -A`: `index.lock: Operation not permitted` in the same external
worktree metadata directory. No commit could be made and no push was attempted. The verified
changes remain in this worktree for Mission Control's explicitly authorized host commit.
Suggested commit message (the failed staging operation created no commit):

```
Fix ITIL category and lifecycle boundaries

Protect category identity, resolve recurring board inheritance, and
publish board events after commit. Preserve localized error parameters
and cover the corrected boundaries with behavioral regressions.

The Cheshire Cat waits for COMMIT before ringing the board bell. 🐈 🔔
```

### Review correction follow-up on mc15

The checkout started clean at `82ad34cad1`. Read the four plan files and confirmed the newly
reported paths before editing. The ledger's previous eight corrections describe the prior review;
these new findings were still present at this HEAD. No accepted group or decision D1–D10 was
reopened. The original sixteen groups remain on this branch together.

- **F057/T268, portal:** `TicketList.tsx` canonicalizes ticket and selected category ids through
  `categoryAliases` for inclusion and exclusion. Empty-category selections combine with other
  selections. The loader depends on the aliases so late option loading is reflected.
  `TicketList.categoryFiltering.test.tsx` renders the actual list, selects standard parents and
  children (including second-board ids), and checks both directions, custom and empty selections.
- **F058/T269, live list:** `listChangeFilters.ts` returns unknown for category comparisons needing
  standard identity expansion. `ChangedSinceLoad.needsQueryReconciliation` and
  `liveTicketChangeWiring.ts` invoke the existing authoritative counts query, even for repeated
  events. No authorization/enrichment route change or new category query is needed.
  `itilLiveCategoryMembership.test.ts` executes the shared SQL predicate with two standard copies,
  a retained migration identity and a foreign tenant, then drives indicator reconciliation before
  and after membership changes. The wiring suite also covers nested predicates.
- **F087/T162/T270, bundle:** both paths in `ticketBundleUtils.ts` read each child's board and
  assessment, then call `prepareTicketFieldPatch` through `prepareBundleChildFields`. A refused
  copy drops only the priority from that child's patch; an accepted direct change clears the
  assessment. Equal patches are grouped by values, not just field names; published changed fields
  are diffed per child. `itilBundlePriorityPropagation.test.ts` calls the real mirror, close and
  reopen writes using SQL, including unchanged/refused priorities and tenant isolation.
  T162 retains only the structural shared-rule check; T235 follows the stronger helper.
- **F011/F106/T272–T273, expected localized errors:** the priority seeder throws a keyed
  `BoardLifecycleError` on collision. The shared default-priority validator supplies keys for
  missing/non-ticket/wrong-family priorities. Its messageParams survive board action boundaries.
  Every locale has the five keys, with regenerated pseudo locales. `itilBoardPriorityErrors`
  calls actual create/switch actions and Spanish localization, verifying transaction rollback
  without adopting a colliding custom row.
- **F028/T271, migration scope:** `repointWorkflowSteps` requires both `type: action.call` and
  `config.actionId: tickets.create`. The compatibility test executes drafts and published versions,
  including nested steps, other action mappings, control-node mappings and foreign tenants; the
  latter inputs stay unchanged on up and down. The migration phase order is unchanged.
- **F036, rollback wording:** the reviewer confirmed the documented pair-journal limitation.
  The PRD acceptance criterion, feature description and guide now agree: a many-to-one remap
  cannot restore individual reference provenance, including a reference already using the correct
  destination copy. No new migration or data repair was added. The guide's stale reference-import
  exception was corrected to describe the accepted registered single-create path.

Added T268–T273 under their owning commit groups. All 146 features and 273 tests retain commitGroup
and implemented=true. These flags account for implementation/tests, not pending runtime gates.
The PRD's converted/stayed list names the new portal rendering and bundle behavior coverage.

Verification (focused only, no full suite or CI watching):

- From `server/`, `../node_modules/.bin/vitest run src/test/unit/itil` plus permission/read-coverage
  contracts, migration compatibility, listChangeFilters, changedSinceLoad, liveTicketChangeWiring,
  both portal category files, boardActions.mutationGuard, ticketBundleUtils.collaboratorAuthority,
  optimizedTicketActions.tenantScopedAuth, inboundTicketDefaultsActions.location and
  boardFieldRules.priorityKind, with `--maxWorkers=1 --coverage.enabled=false`:
  **33 files, 237 passed / 1 failed**. The failure was T235's stale requirement for
  `findBoardFieldProblems` in bundle propagation. It now requires `prepareTicketFieldPatch`;
  the whole guard suite rerun passed **25/25**. All 33 files pass across these runs; counts overlap.
- New regressions included above: portal render **1**, SQL live membership **3**, bundle writes
  **3**, board action errors **6**, migration compatibility **5 total**. Initial bundle-fixture
  failures were missing SQLite columns/default handling; corrected without weakening assertions
  or mocking the shared rules. These fixtures do not replace PostgreSQL/Citus validation.
- Tickets and client-portal workspace typechecks passed. `npm run build:shared` passed with
  NX_DAEMON=false and task-local NX cache/data directories.
- `npm run test:i18n`: locale validation/audits and **81/81** tests passed.
- Board-field guard passed. Migration lint: **0 violations**, 22 annotations, none stale. The
  three card migrations follow available origin/main's latest migration, the portal-notices file.
- `npm run generate:artifacts` passed. OpenAPI and MCP/chat registries are unchanged. Artifact
  drift reports only the intentionally changed xx/yy ticket pseudo-locales pending commit;
  that check against committed HEAD is not a pass. `git diff --check` passed.

Outstanding host/pipeline work; the card is **not passed**:

- Fetch fails opening `FETCH_HEAD` (`Operation not permitted`). Merge fails before changing
  files because `ORIG_HEAD.lock` cannot be created. Git metadata resides outside the writable
  worktree. Available origin/main has 44 commits absent from HEAD; the final remote check returned
  `2873e9c2ee`. No claim is made about unfetched main's migration order or a merged tree. The host
  must merge, not rebase, and repeat affected checks.
- Post-merge slot install/rebuild/migration/restart remains outstanding. No database connection
  was attempted or claimed to fail. This round changed repository files only under the latest
  scope. PostgreSQL/Citus, the 44-surface suite and runtime checks remain pipeline work.
- Real-SLA tracking remains unisolated and unverified. No cause is invented. Subscriber/recovery
  tests and the historical production-build proof do not establish that runtime acceptance now
  passes. No production build or browser walkthrough was repeated under the pipeline boundary.
- `PR_BODY.md` contains this run's Testing update, distinguishing it from historical evidence.
  The external PR was not modified or opened.

No agents, scheduled tasks, stashes, external containers or databases were created. Task-local
build caches/logs are removed before handoff. Nothing was pushed.

The requested staging attempt (`git add -A`) failed creating the external worktree metadata's
`index.lock`: `Operation not permitted`. No commit was created. The verified diff remains for
Mission Control's authorized host commit; a clean committed tree cannot be produced here.
Suggested commit message:

```
Fix ITIL filters and propagation boundaries

Match portal categories across boards and reconcile live membership
through the list query. Prepare bundle child patches, limit workflow
migration scope, and return localized board priority errors.

The Cheshire Cat clears each child's assessment before changing hats. 🐈 🎩
```

### Review corrections: ownership, picker freshness and SLA completion (mc15)

Started from clean `85740cc204`, read the four plan files and confirmed the review's three code
references. All original groups remain together; accepted changes and D1–D10 are preserved.

- **F040/F048/F049, T274:** `boardFieldRules.findCategoryParentBoardProblem` is shared by web
  category creates/reparenting and REST create/update/move. The effective board matters on a
  board-only move too. Web parent moves keep the existing child cascade but refuse foreign or
  locked children; REST refuses a move that strands children. Ticket validation checks a child's
  board even when its parent id matches. Legacy unrelated ticket edits remain valid. Both web
  creates now require ticket_settings/update; the permission scanner exposed the missing gates
  after the shared hierarchy lookup made their tenant reads visible. The REST cycle helper also
  stops treating every new child (no id yet) as a cycle. Same-board positive cases cover this.
- **F098, T178/T275:** `InlinePriorityPicker` has no module cache. It reloads on opening and board
  changes and ignores superseded responses. Its render suite covers moving from custom to ITIL,
  changing the same board's type and reopening/remounting, and an old request arriving last. The
  source-text cache-key test is replaced, and the PRD converted/stayed list records that change.
- **F129, T224/T276:** `slaService.recordResolution` builds completion from the locked ticket
  snapshot used to persist the result. The subscriber publishes it after commit and retains the
  builder's idempotency key on retries. Both MSP writers and bundle close stop publishing their
  own completion. Service/subscriber regressions cover met/breached, missing policy/deadline,
  failure and publication order; the MSP update test asserts no duplicate. Existing structural
  SLA pins now prohibit per-writer completion. This is not proof of the missing-clock report's
  cause; start-event delivery on the running slot remains unverified.
- **T035:** the inbound-default integration assertion still expected the generic invalid-priority
  key, although the shared validator returns the specific localized missing-priority key. Fixed
  that assertion without changing the refusal, fixture or case. Its database suite is not claimed
  as run in this round.

The PRD, feature descriptions and test list reflect these corrections. All 146 features and 276
listed tests retain commitGroup and implemented=true. Flags describe code/tests, not acceptance.

Verification:

- From `server/`, `../node_modules/.bin/vitest run src/test/unit/itil` plus permission/read-coverage,
  `slaSubscriber`, `boardFieldRules.priorityKind`, `ticketSlaStageEvents`, `slaService`,
  `InlinePriorityPicker`, `optimizedTicketActions.liveUpdates` and inbound-default location suites,
  with `--maxWorkers=1 --coverage.enabled=false`: 30 files, 245 passed / 2 failed initially.
  The failures were the missing create permission gates and stale per-writer SLA source pin above.
  Reran those files plus category ownership, subscriber and category copy after fixing them:
  **5 files / 42 passed**. Taking the last result of each file, **31 files / 255 tests pass**.
  An initial new-test collection error was an incorrect relative import, fixed before these runs.
- Category ownership **11**, Activities render **3**, SLA service **29**, subscriber **12**, MSP
  event updates **27**, category copy **6**, inbound-default location **9**. SQL fixtures execute
  real Knex DML in memory; they do not substitute for PostgreSQL locks or Citus validation.
- `npm run typecheck --workspace=@alga-psa/tickets` and `--workspace=@alga-psa/sla` passed.
  user-activities has no typecheck script; `node_modules/.bin/tsc --noEmit -p
  packages/user-activities/tsconfig.json` passed instead.
- `npm run build:shared` failed in Nx with `Operation not permitted`, also with
  `NX_ISOLATE_PLUGINS=false` and worktree-local NX cache/data directories. The target's underlying
  `npm run build --workspace=@alga-psa/shared` (`tsup`) passed. No claim that Nx succeeded.
- `npm run guard:ticket-board-field-rules` passed, including after the final code changes.
  `npm run lint:migrations`: **0 violations, 22 annotations honored, 0 stale**. The card migrations
  still sort after available origin/main's `20261124000000_create_client_portal_notices.cjs`.
- `npm run test:i18n`: validation/audits clean, **81 passed**. `npm run generate:artifacts` passed
  with no generated-file changes. `node scripts/ci/artifact-drift.mjs --no-generate`: clean.

Outstanding gates (not passed):

- Initial and final `git fetch origin main` fail opening external worktree metadata's `FETCH_HEAD`:
  `Operation not permitted`. `git merge origin/main` fails creating `ORIG_HEAD.lock` in that same
  directory. Available origin/main has 44 commits absent from HEAD. No merge was performed; no
  current-main, install, post-merge package rebuild, migration or dev-server restart is claimed.
- PostgreSQL/Citus, full second-board surface and live runtime checks remain pipeline/host work
  under the latest repository-only boundary. No database connection was attempted or claimed to
  fail. No browser or production-build repeat was made. The missing real-SLA start observation
  remains unisolated and is not marked passed.
- `PR_BODY.md` has this round's Testing section, distinguishing current focused evidence from
  historical production-build/browser checks. No external PR edit or push occurred.

No agents, scheduled tasks, stashes, external databases or containers were created. Only this
worktree was changed; temporary build/test logs and caches are removed before handoff.

The final `git add` attempt failed creating the external worktree metadata's `index.lock`:
`Operation not permitted`. No commit could be made. Changes remain in the worktree for the
operator-authorized host commit; a clean committed tree is impossible under these permissions.
Suggested commit message:

```
Fix ITIL ownership and SLA completion

Enforce category hierarchy ownership, refresh Activities priorities when
boards change, and publish SLA completion through the shared resolution
boundary. Add behavioral regressions and update the review evidence.

The White Rabbit keeps one resolution clock for every closing door. 🐇 ⏱️
```

### Scoped review repair: REST filters and SLA entry delivery (mc15)

Started clean at `6408a03840`, read all four plan files, and confirmed the latest review's exact
paths before editing. The original sixteen groups and prior accepted review corrections remain
intact. No settled decision or migration body changed.

- **F058/T277:** `TicketService.applyTicketFilters` used exact category/subcategory equality.
  Both queries in `list` call it, so both now use `sameCategoryOrStandardCopy` with the tenant.
  Field-read authorization still precedes filtering, the outer queries retain tenant scope,
  and board/other constraints remain combined with the parenthesized standard-identity predicate.
  The service regression executes result/count queries with pagination, two boards, both parent
  and child ids, retained migration ids, custom rows and foreign tenants. The guard allow-list
  reason now documents this matching as well as the existing display joins.
- **F129/T278:** the ticket-created subscriber registered SLA entry publication on the generic
  after-commit queue. `flushAfterCommitHooks` logs and swallows rejection by design, so the
  handler could acknowledge a failed publication. It now returns the event with the backend
  actions from its transaction and awaits publication after that transaction resolves. Failure
  reaches the event bus, or `withInboundOutboxDelivery` records it for recovery; successful
  delivery proceeds to timer dispatch. The builder and its idempotency key are unchanged.
  Tests use the real hook queue for the failure case (rather than a mock that propagates hook
  errors), retry the handler, and assert no event/timer on a failed commit. The completion path,
  SLA policy resolution, start service and shared after-commit implementation are unchanged.
- **F121/T279:** added `board-type-help-button` to the reviewed edit-mode help button. The render
  test checks the id and opens the existing ITIL explanation. No new UI text or theme change.

Code review checked query grouping/tenant bindings and result/count parity, unreadable field
handling, transaction ownership, the normal handler's rethrow, and the inbound ledger's failure
recording before acknowledgement. These are the reviewed defects; no cause or product fix is
invented for the unisolated browser observation of missing SLA clocks.

Focused verification, from `server/`:

```sh
../node_modules/.bin/vitest run \
  src/test/unit/api/ticketService.standardCategories.test.ts \
  src/test/unit/api/ticketListTenantScopedAuth.contract.test.ts \
  src/test/unit/sla/slaSubscriber.test.ts \
  ../shared/services/tickets/__tests__/ticketSlaStageEvents.test.ts \
  ../packages/event-bus/src/index.pending.test.ts \
  ../packages/event-bus/src/index.poison.test.ts \
  ../packages/tickets/src/components/settings/BoardsSettings.boardTypeSwitch.test.tsx \
  src/test/unit/itilSlaContract.test.ts --maxWorkers=1 --coverage.enabled=false
```

Final result: **8 files / 48 tests passed**. The first three-file run passed the 11 REST and 14
subscriber tests; the new UI test initially asserted a nonexistent explanation text key. Corrected
it to the existing categories heading, then all five UI cases passed in the final run above.
`npm run guard:ticket-board-field-rules` passed. `npm run lint:migrations` passed against fetched
origin/main: **0 violations, 22 annotations honored, 0 stale**. `git diff --check` passed.
No shared module, API schema or locale changed, so build:shared, artifact regeneration and i18n
were not repeated. The SQL fixtures are connectionless and do not claim PostgreSQL/Citus coverage.
All 146 features and 279 listed tests retain commitGroup and implemented=true; this accounting
is not a pass of the outstanding main/runtime gates. PRD and PR_BODY describe this exact scope.

Main integration and host handoff:

- `git fetch origin main` succeeded. Available and final remote main is `2472a1b74b`, with 49
  commits absent from HEAD. The three ITIL migrations still sort after its last migration,
  `20261124000000_create_client_portal_notices.cjs`.
- The one `git merge --no-commit origin/main` attempt failed before mutation:
  `fatal: update_ref failed for ref 'ORIG_HEAD': cannot lock ref 'ORIG_HEAD'` /
  `ORIG_HEAD.lock: Operation not permitted` in the parent checkout's worktree metadata.
  Per the operator's explicit instruction, no Git metadata write was retried and no permission
  settings were changed. No merge or commit is claimed. Mission Control must merge current main
  and commit the verified repair from the host; preserve both sides' existing work.
- Post-merge install, package rebuild, migrations, restart and affected verification remain
  blocked on that merge. No slot/shared infrastructure was touched. No browser was driven before
  the required main integration; the pipeline owns the narrow runtime acceptance check. Prior
  production-build, theme and board-switch evidence was not rerun or claimed as fresh.
- Only repository files were changed. No external resources, agents, scheduled work, stashes or
  push were created. Temporary test logs are removed before handoff. The local PR_BODY Testing
  section is updated; no external PR was opened or edited.

Suggested host commit (the failed merge prevented the requested Git work):

```
Fix ITIL REST filters and SLA entry delivery

Match standard categories across boards in REST results and counts.
Propagate post-commit SLA entry publication failures for recovery, and
identify the board type help button. Cover each repair with regressions.

The White Rabbit rings the SLA bell only after COMMIT. 🐇 🔔
```


## Scoped review repair: transport, mobile and CSV (2026-11-25)

Read the four plan files and confirmed the latest review references before changing code. All
16 groups were already implemented; this round repairs F129, F102 and F071 rather than repeating
accepted work. Prior REST standard-category filtering and the board-type help id are unchanged.

- `shared/services/tickets/ticketSlaStageEvents.ts`: entered/met/breached now pass `strict: true`
  to `publishWorkflowEvent`. The existing publisher forwards this to `EventBus.publish`, whose
  catch now rethrows actual Redis failures to the awaiting subscriber. Its recovery boundary
  therefore sees the failure after commit. The transport regression exercises that complete
  helper → publisher → EventBus → XADD path with mocked Redis, then a successful retry with the
  same payload idempotency key. No real Redis service or new recovery system was created.
- `ee/mobile/src/features/ticketDetail/hooks/useTicketPriority.ts`: loaded options carry their
  tenant/board key; a changed key clears the picker and invalidates outstanding requests. The
  returned list cannot expose another board's loaded options. Stale success, failure and thrown
  requests cannot replace the current list/error/loading state or populate its cache. The hook
  tests also cover returning to the original board through its own cache. Existing assertions
  that predated board-keyed requests were updated to expect the board parameter/key.
- `packages/tickets/src/actions/ticketImportActions.ts`: localize each shared problem with its
  messageKey/messageParams, then localize the row wrapper before returning a string. The missing
  fitting priority has its own row key. No result schema or UI rendering changes are necessary.
  All locale packs have both keys and pseudo-locales are regenerated. The new action test uses
  the real localizeActionError boundary and i18next with the locale packs; field preparation is
  isolated, with mismatch metadata produced by the real shared mismatch formatter.
- `server/src/test/unit/sla/slaSubscriber.test.ts`: publication assertions also require strict
  mode. Three assertions initially failed because the publisher gained its second argument;
  after correcting both assertion sites, all 14 subscriber tests pass.

Plan accounting: F071/F102/F129 descriptions now include these guarantees; T280–T282 record their
behavioral regressions with their original commit groups. All 146 features and 282 tests retain
commitGroup and implemented=true. This does not waive the outstanding main integration gate.
PRD and the local PR_BODY Testing section describe the same scope and limitations.

Focused commands and final results (no full suite):

- From `packages/event-bus`: `npx vitest run src/ticketSlaStageEvents.transport.test.ts` — 3 passed.
- From `ee/mobile`: `npx vitest run src/features/ticketDetail/hooks/useTicketPriority.test.ts
  src/features/ticketDetail/hooks/useTicketPriority.family.test.ts` — 17 passed.
- From `packages/tickets`: `npx vitest run src/actions/ticketImport.boardFields.test.ts
  src/actions/ticketImport.permissions.test.ts src/components/TicketImportDialog.priorities.test.tsx`
  — 25 passed.
- From `server`: `../node_modules/.bin/vitest run src/test/unit/sla/slaSubscriber.test.ts
  ../shared/services/tickets/__tests__/ticketSlaStageEvents.test.ts
  ../packages/event-bus/src/index.pending.test.ts ../packages/event-bus/src/index.poison.test.ts
  src/test/unit/itilSlaContract.test.ts --maxWorkers=1 --coverage.enabled=false` — final results
  across these files: 31 passed. The subscriber was rerun separately after the assertion fixes:
  14 passed. The other four files passed on their first run.
- From `server`: the same Vitest command for `src/test/unit/itilPriorityPickersContract.test.ts`
  — 8 passed, including the previously repaired T180; the shared family helper is preserved.
- Total unique focused coverage: **12 files, 84 tests passed**.
- `node scripts/generate-pseudo-locales.cjs`, `node scripts/validate-translations.cjs`,
  `node tools/i18n/audit-all.cjs` — passed, no missing/untranslated/forbidden keys or placeholder
  mismatches. `node --test tools/i18n/tests/glossary.test.mjs
  tools/i18n/tests/template-parity.test.mjs` — 38 passed.
- `node scripts/guard-ticket-board-field-rules.mjs` and `git diff --check` — passed.
- `NX_DAEMON=false npm run build:shared` failed before building: Nx attempted a workspace-data
  lock under the parent checkout and received `Operation not permitted (os error 1)`.
  No permissions changed. Running the target's build command directly, `cd shared &&
  ../node_modules/.bin/tsup --silent`, succeeded (exit 0). No production build is claimed.

Review and remaining host gate:

Code review followed strict publication into the actual catch/rethrow and the subscriber's
post-commit await/retry boundary; checked board-keyed rendering, effect cleanup and stale request
writes; and followed nested message translation into the unchanged dialog string rendering.
There is no schema/migration change in this round. Existing migration/artifact evidence is reused;
merged-main regeneration and runtime verification cannot be claimed before the host merge.

`git status --short` was clean at the start. `git rev-list --left-right --count origin/main...HEAD`
reports 49 main-only / 70 branch-only commits. Read-only `git ls-remote origin refs/heads/main`
confirms the remote still names `2472a1b74bbda2e512b9b98f0f3a93fedb9c4c0e`. The previous round's
`ORIG_HEAD.lock: Operation not permitted` is the outstanding host-owned merge blocker. Per the
operator, no Git metadata writes, merge/commit retries or permission changes were attempted.
Mission Control must commit this repair and complete the merge, preserving existing work, then
regenerate artifacts and synchronize/verify the slot. This card is **not passed** until that gate
is satisfied. A commit permission limitation alone is not a defect in these completed repairs.

No agents, scheduled work, external resources, live infrastructure, browser session, stash,
external PR mutation or push were used. The unisolated missing-clock observation is not assigned
a cause and has no new product fix. Prior production/theme/switch evidence is not claimed fresh.

Suggested host commit:

```
Fix SLA delivery and board priority freshness

Propagate Redis failures from SLA stage publication, discard mobile
priority options after board moves, and localize CSV board-field errors.
Cover transport retries, stale responses and translated row failures.

The White Rabbit delivers the SLA bell to the right board. 🐇 🔔
```


## Scoped review repair: retained filters and board deletion (2026-11-25)

Confirmed the latest review against clean HEAD `8815c74626`. The original 16 groups and earlier
accepted operator findings were not reopened. The three code findings were reproduced by tracing
`standardCategoryFilterOptions`, the category option action and portal/project comparisons;
`BoardService.delete` through `deleteBoardCore`; and the deletion success result into the editor.

Changes:

- `boardFieldRules.attachRetainedCategoryFilterIds` reads the migration journal within `tenant`,
  restricted to the standard identities present in the supplied categories. The authenticated
  `getTicketCategories` action attaches that filter-only metadata without changing category
  identity, flags, board, label or hierarchy. No new table reader outside the shared boundary.
- `standardCategoryFilterOptions` separates live-copy `aliases` from `retainedAliases`. The
  shared client matcher implements the SQL predicate's direction: an old selection matches its
  original plus live copies; a live selection does not include tickets on retained custom rows.
  Portal inclusion/exclusion and both project selectors use it. A migration data-phase fixture
  compares real SQL and client results for parents, children, originals and foreign identities;
  the real option action and three rendered surfaces cover the load and comparison boundaries.
- `deleteBoardCore` accepts `confirmLastItilBoard` independently of `cleanupItil`. REST explicitly
  confirms without priority cleanup. The web action carries that confirmation, and the existing
  Delete only button now submits it. Force/confirmation bypass no dependency checks. Service tests
  cover the last-board deletion, foreign-tenant preservation and default, ticket, email, template
  and sender-route blockers. Existing co-managed and mutation guards remain green.
- Successful deletion returns locale keys and category counts plus optional priority cleanup
  metadata. BoardsSettings translates the full toast, including cleanup; the Spanish render test
  verifies actual interpolated text. Every locale has the keys; pseudo-locales are regenerated.
  The two Postgres assertions that formerly inspected English now inspect cleanup metadata.
- Removed the reviewed extra trailing blank line in `emailWorkflowActions.ts`; no behavior change.

PRD, F057/F058/F112/F142 and new T283–T285 describe these repairs, retaining original commitGroup
values. All 146 features and 285 tests remain marked implemented; this is implementation
accounting, not a pass of the main-integration or runtime gates. PR_BODY Testing now reports this
round separately from earlier accepted evidence.

Focused verification, final unique results (**12 files, 92 tests passed**):

- From `server`, `../node_modules/.bin/vitest run
  src/test/unit/api/boardService.itilDelete.test.ts
  migrations/__tests__/itilCategoryCompatibility.test.ts --maxWorkers=1 --coverage.enabled=false`:
  8 + 6 passed.
- From `packages/tickets`, `../../node_modules/.bin/vitest run
  src/components/settings/BoardsSettings.boardTypeSwitch.test.tsx --maxWorkers=1`: 7 passed.
- From `packages/projects`, the same relative Vitest command for
  `src/components/__tests__/PrefillFromTicketDialog.test.tsx` and
  `src/components/__tests__/TaskTicketLinksPrefill.test.tsx`: 14 passed.
- From `packages/client-portal`, the same command for
  `src/components/tickets/TicketList.categoryFiltering.test.tsx` and
  `src/components/tickets/TicketList.standardCategories.contract.test.ts`: 1 + 3 passed.
- From `server`, the command above for `src/test/unit/itilReviewCategoryMutations.test.ts`,
  `src/test/unit/itilBoardLifecycleContract.test.ts`, and
  `src/test/unit/api/ticketService.standardCategories.test.ts`: 4 + 6 + 11 passed.
- From `packages/tickets`, `boardActions.coManagedDeactivation.test.ts`: 4 passed. The adjacent
  `boardActions.mutationGuard.test.ts` failed collection because that package's config cannot
  resolve `@alga-psa/auth/localizeActionError`. From `server`, the server Vitest command for
  `../packages/tickets/src/actions/board-actions/boardActions.mutationGuard.test.ts`: 28 passed.
  No source/test change was needed for this config difference, and no case was skipped.
- `node scripts/generate-pseudo-locales.cjs`, `node scripts/validate-translations.cjs`,
  `node tools/i18n/audit-all.cjs`: passed. `node --test tools/i18n/tests/glossary.test.mjs
  tools/i18n/tests/template-parity.test.mjs`: 38 passed.
- `node scripts/guard-ticket-board-field-rules.mjs`: passed.
- `cd shared && ../node_modules/.bin/tsup --silent`: exit 0. Used the direct build after the
  previous round's Nx lock denial; did not retry parent metadata or change permissions.
- Current-worktree `git diff --check`: passed. `git diff --check origin/main` (two-dot comparison
  to unmerged main) also sees whitespace on lines 92–95 of untouched
  `packages/client-portal/src/components/settings/ClientDetailsSettings.tsx`; no unrelated edit
  was made there. The reviewed email-workflow trailing blank is removed.

Review and host gate:

Read-only `git ls-remote origin refs/heads/main` still returns `2472a1b74b`; the local remote ref
agrees, with 49 main-only and 71 branch-only commits. The prior `ORIG_HEAD.lock: Operation not
permitted` remains a host-owned integration gate, not a product defect or an acceptance waiver.
Per the operator's explicit instruction, no merge/commit metadata writes were retried and no
permission settings were changed. Mission Control must commit this repair and complete the
merge, preserving existing work, then regenerate artifacts and synchronize/verify the slot.
No current merged-main install, migration, restart or artifact verification can be claimed.

No API schema or migration changed; no new OpenAPI/MCP/chat output is needed for these code
repairs alone. No live database/Citus suite, full suite, production build or browser was run.
The database deletion suite's two metadata assertions were updated but not executed here; the
new connectionless service test drives the same lifecycle. Prior production/theme/switch evidence
is historical. The missing-clock observation remains unisolated; no new SLA change was made.
No external resources, agents, scheduled work, stashes, external PR mutation or push were created.

Suggested host commit:

```
Fix retained filters and ITIL board deletion

Match retained category identities in portal and project filters.
Separate last-board confirmation from optional priority cleanup and
localize deletion summaries. Add focused behavioral regressions.

The Cheshire Cat keeps old category paths visible. 🐈 🗂️
```

## Scoped review repair: committed SLA pause recovery (mc15)

Started clean at `fe1cc44adb`. Read the four plan files and confirmed the review's subscriber,
pause/start service, backend dispatcher and Temporal workflow references. All sixteen groups and
the accepted review repairs remain in place; this round changes only the outstanding F129/T278
recovery behavior and its evidence. The missing-clock observation remains unisolated.

The review is correct: stage publication could fail after the creation pause committed, before
backend dispatch. Redelivery gets a new start action but ordinary `syncPauseState` returns no
action for an already-paused row. The Temporal workflow starts active and only reconciles lost
resumes, so the original pause would never reach it.

- `slaPauseService.syncPauseState` accepts opt-in `replayPausedState`. When the current pause
  condition still holds and the row is already paused, it returns the pause action with the
  current reason without writing the ticket or its audit log. Default behavior stays unchanged.
- The creation subscriber requests replay only when it has a backend start action. Publication
  still happens after commit and still rejects for delivery recovery. On a successful retry,
  dispatch receives start then pause. A failed pause synchronization now rejects the transaction
  rather than committing an active backend start without a known pause state.
- `slaSubscriber.pauseRecovery.test.ts` executes the real start/pause services, real dispatcher
  and real Temporal adapter. The existing SQLite fixture executes service DML and transactions;
  the advisory lock and network client are substituted. It proves the first failure leaves a
  committed pause with no timer dispatched; redelivery starts the same workflow and signals its
  pause for status, awaiting-client and contributed co-managed reasons. It also asserts unchanged
  ticket fields, one pause audit entry, and identical published payload/idempotency key.
- The pause-service tests retain ordinary no-op behavior, exercise opt-in replay without writes,
  and cover active tickets. Subscriber tests retain no-policy, created-closed, commit failure and
  publication failure coverage and add failed-pause rollback cases with explicit/fallback errors.
- F129 and T278 descriptions, PRD and PR_BODY Testing describe this behavior. All 146 features
  and 285 test entries retain their commitGroup and implemented=true. Those flags do not satisfy
  the outstanding main/runtime acceptance gate.

Verification:

```sh
cd server
../node_modules/.bin/vitest run \
  src/test/unit/sla/slaSubscriber.test.ts \
  src/test/unit/sla/slaSubscriber.pauseRecovery.test.ts \
  ../packages/sla/src/services/__tests__/slaPauseService.test.ts \
  ../packages/sla/src/services/__tests__/slaBackendSignals.test.ts \
  ../packages/sla/src/services/__tests__/slaPauseReevaluation.test.ts \
  --maxWorkers=1 --coverage.enabled=false
```

Final result: **5 files, 71 tests passed** (16 + 3 + 36 + 12 + 4). The initial new-file run had
an incorrect relative import depth; it was corrected before running its behavior. As a negative
control, temporarily disabling replay in the subscriber made all three recovery cases fail at
the missing Temporal pause; the implementation was restored and the final run above passed.
`node scripts/guard-ticket-board-field-rules.mjs` and `git diff --check` pass.

Code review checked the optional argument's unchanged default for other callers, current pause
reason selection, no timestamp/audit mutation on replay, rollback on sync failure, post-commit
publication ordering, and sequential start/pause dispatch into Temporal's idempotent pause
handler. It does not claim to repair network failures swallowed by the existing best-effort
backend dispatcher or to prove the missing-clock observation's cause. No UI, locale, shared
module, API schema or migration changed, so unrelated builds, artifact generation, i18n and
browser checks were not repeated. No live PostgreSQL/Citus or Temporal service was used.

Main/commit handoff remains blocked as previously recorded at the scoped REST/SLA repair:
read-only `git ls-remote origin refs/heads/main` and `git rev-parse origin/main` both name
`2472a1b74b`; `git rev-list --count HEAD..origin/main` is 49. The prior merge failed on
`ORIG_HEAD.lock: Operation not permitted` in the parent checkout's worktree metadata. Per the
operator, no Git metadata writes or permission changes were retried. Mission Control must
commit these changes and merge main from the host, preserving existing work, then regenerate
artifacts and install/rebuild/migrate/restart/verify the slot. This card is **not passed** while
that integration gate is outstanding; no clean committed tree or current merged runtime is
claimed. No external resources, agents, scheduled work, stash, external PR change or push were
created. The in-memory SQL fixtures were closed by their test cleanup.

Suggested host commit:

```
Fix SLA pause replay after publication failure

Reconstruct committed pause actions when creation delivery restarts an
SLA backend. Preserve pause timestamps and audit history, reject failed
pause synchronization, and cover redelivery through the Temporal adapter.

The White Rabbit remembers which SLA clock was paused. 🐇 ⏸️
```


## Scoped review repair: SLA provenance and committed deadlines (mc15)

Started clean at `cbd270eaf6`. The latest review's three code findings hold at the cited sites:
`slaSubscriber.ts` constructs stage entry without provenance, `slaService.startSlaForTicket`
reinitializes a committed timer on redelivery, and the guard job checks out then scans without
installing TypeScript. The fourth finding is the existing host-owned main integration blocker.
The original sixteen groups and accepted earlier amendments were preserved, not repeated.

Implementation and self-review:

- `server/src/lib/eventBus/subscribers/slaSubscriber.ts` forwards exactly the validated source
  payload's `workflowRunId` and `workflowLineage` via the existing builder's `payloadExtras`.
  The two provenance fields survive the real publisher's Redis serialization. Ordinary events
  gain no invented provenance. The existing workflow launcher's lineage guard still rejects a
  workflow already in the chain and allows unrelated workflows.
- `packages/sla/src/services/slaService.ts` reads the current SLA fields after acquiring the
  existing ticket SLA lock. If `sla_started_at` exists, it returns that snapshot and reconstructs
  the undelivered backend start using the current ticket policy/priority, schedule and thresholds.
  It does not re-resolve defaults, recalculate dates or write another start audit entry. Tenant
  scoping remains structural on every query. A resolved snapshot yields no start action, and the
  subscriber skips pause synchronization for it. The original unstarted/no-policy path stays.
- The real-service SQLite recovery suite now executes pause/resume between failed publication
  and redelivery. A ten-minute extension remains on both deadlines and due_date; pause totals,
  start/policy fields and all audit rows stay equal. Variants finish active, paused again or
  resolved. Defaults and targets change before retry to prove recovery reads committed state.
  The stage key stays stable while targetAt reflects the current committed deadline. The three
  previous status/awaiting-client/contributed-pause replay cases still pass, with one start audit
  row as well as one pause audit row. Temporal network calls remain mocked.
- `.github/workflows/ticket-board-field-rules-guard.yml` installs locked dependencies after
  setting up Node 22, before scanning. The new structural test checks step order and the locked
  TypeScript dependency. This is an appropriate structure assertion for CI wiring, not a
  source-text substitute for product behavior. The scanner's real positive/negative fixtures
  continue to execute. No hosted CI job was watched or claimed successful.
- F129/F135 and T286–T288 record these corrections in the lists; PRD and PR_BODY Testing match
  the actual behavior and evidence. All 146 features and 288 tests retain commitGroup and are
  marked implemented. This accounting does not waive the main/runtime acceptance gate.

Focused commands and final results:

```sh
cd server
../node_modules/.bin/vitest run \
  src/test/unit/sla/slaSubscriber.test.ts \
  src/test/unit/sla/slaSubscriber.pauseRecovery.test.ts \
  ../packages/sla/src/services/__tests__/slaService.test.ts \
  ../packages/sla/src/services/__tests__/slaBackendSignals.test.ts \
  src/test/unit/itilBoardFieldRulesGuard.test.ts \
  --maxWorkers=1 --coverage.enabled=false
```

**5 files, 90 tests passed** (17 + 6 + 29 + 12 + 26).

```sh
cd server
../node_modules/.bin/vitest run \
  src/test/unit/sla/slaSubscriber.pauseRecovery.test.ts \
  ../packages/sla/src/services/__tests__/slaPauseService.test.ts \
  ../packages/sla/src/services/__tests__/slaLock.test.ts \
  ../packages/sla/src/services/__tests__/slaBackendIntegration.test.ts \
  ../packages/sla/src/services/__tests__/slaCeLifecycle.test.ts \
  ../packages/event-bus/src/ticketSlaStageEvents.transport.test.ts \
  ../shared/services/tickets/__tests__/ticketSlaStageEvents.test.ts \
  --maxWorkers=1 --coverage.enabled=false
```

**7 files, 65 tests passed** (6 + 36 + 10 + 4 + 1 + 3 + 5). The six recovery cases overlap with
and are not double-counted from the first command.

```sh
cd services/workflow-worker
../../node_modules/.bin/vitest run src/v2/WorkflowRuntimeV2EventStreamWorker.test.ts \
  -t 'workflow lineage guard' --maxWorkers=1 --coverage.enabled=false
```

**3 selected tests passed**; 51 other cases excluded by the name filter, not changed or removed.
Unique total: **12 files, 152 tests passed**. The guard suite includes the repository scan and
all its failure fixtures. No new test failed in these runs. No shared module, migration, public
API schema or UI changed, so no shared build, migration, artifact regeneration, locale run or
browser repetition was needed for these repairs alone. The separate post-merge checks remain.

Main and commit handoff:

Read-only `git ls-remote origin refs/heads/main` at both start and end returned `2472a1b74b`;
`git rev-parse origin/main` agrees and `git rev-list --count HEAD..origin/main` remains 49.
The previous `ORIG_HEAD.lock: Operation not permitted` was already established in this card.
As instructed, no Git metadata write was retried and no permission settings were changed.
Mission Control must commit this finished repair from the host and merge main, preserving the
accepted work, before artifact regeneration and slot install/rebuild/migrate/restart/verification.
Those integration and runtime gates remain blocked, not passed; no merged-main evidence is claimed.
The working-tree changes are intentional host-commit input, not a clean-tree claim.

No external resources, production actions, agents, scheduled work, stashes, external PR mutation
or push were created. SQL fixtures use in-memory SQLite and close through their cleanup. Prior
production/browser evidence remains historical; the missing-clock observation is unisolated.

Suggested host commit:

```
Fix SLA retry state and workflow provenance

Preserve committed SLA deadlines and workflow lineage on creation
redelivery. Cover intervening resumes and install the guard's scanner
dependency before CI execution.

The White Rabbit keeps his deadline and breadcrumb trail. 🐇 🕰️
```


## Scoped review repair: Temporal recovery clock after host merge (mc15)

Started clean at host merge `7a051b631e` (parents `da6c20837e`, `3812dd10f6`). The four plan
files retain the accepted sixteen groups; no group was reopened. The review references still
hold: slaService reconstructs a backend start from current targets, TemporalSlaBackend forwards
those targets only, and sla-ticket-workflow initializes a new clock. The prior database-only
recovery assertions did not test the resulting worker deadlines. This is a confirmed defect in
recovery, independent of the unisolated missing-clock browser observation.

Implementation and self-review:

- `packages/sla/src/services/slaService.ts` selects the committed response completion, pause
  timestamp and pause total under its existing ticket lock. Recovery actions include those and
  the original start/deadlines in `SlaRecoveryTiming`. Duration for each live clock is derived
  from its committed deadline, subtracting the existing wall-clock pause extension before
  counting business minutes. Current target edits no longer replace the stored clock. No ticket
  or audit row is written by recovery; no policy/default resolution or tenant boundary changes.
- `slaBackendActions.ts`, `backends/ISlaBackend.ts`, `types/index.ts` and the enterprise
  `TemporalSlaBackend.ts` carry the optional recovery snapshot through to workflow input. CE's
  existing backend behavior is unchanged. Already-started handling is retained.
- `sla-ticket-workflow.ts` initializes from the snapshot. A replayed pause updates its reason
  without replacing the original pause timestamp. Resume shifts live deadlines only by the new
  pause duration. At 100%, the committed deadline plus subsequent pauses is authoritative.
  Response completion and absent deadlines prevent new response notifications. Continue-as-new
  uses its carried state first, preserving notification/escalation progress and pause totals.
  Inputs without recovery keep their existing path and both merged escalation patch markers.
- Existing policy schedules and notification/escalation settings remain in use. This repair
  reconstructs no historical policy revisions and does not change the best-effort backend
  dispatch policy. It fixes the reviewed newly-started recovery workflow, not unrelated timer
  delivery or the missing-clock observation.
- `slaSubscriber.pauseRecovery.test.ts` now runs the adapter's actual input through the actual
  workflow with mocked Temporal primitives. It still executes the real services, dispatcher and
  adapter with the connectionless SQL fixture. Assertions cover stored and worker deadlines,
  notification/escalation times (including 110%), an additional delayed pause/resume, rollover,
  completed responses, a missing response deadline, and a business-hours weekend. The original
  status/awaiting-client/contributed pause recovery and resolved-ticket cases remain.
- F129 and new T289, PRD and PR_BODY document the repair. All 146 features and 289 tests have
  implemented=true and retain commitGroup. This accounting is not full runtime acceptance.

Focused verification:

```sh
cd server
../node_modules/.bin/vitest run \
  src/test/unit/sla/slaSubscriber.test.ts \
  src/test/unit/sla/slaSubscriber.pauseRecovery.test.ts \
  ../packages/sla/src/services/__tests__/slaService.test.ts \
  ../packages/sla/src/services/__tests__/slaBackendSignals.test.ts \
  ../packages/sla/src/services/__tests__/slaPauseService.test.ts \
  ../packages/sla/src/services/__tests__/slaBackendIntegration.test.ts \
  ../packages/sla/src/services/__tests__/slaCeLifecycle.test.ts \
  src/test/unit/itilBoardFieldRulesGuard.test.ts \
  src/test/unit/product/permissionCoverage.contract.test.ts \
  src/test/unit/product/readAuthorizationCoverage.contract.test.ts \
  --maxWorkers=1 --coverage.enabled=false
```

**10 files, 144 tests passed.** The recovery suite contains 10 cases; the guard includes the
repository scan and its negative fixtures. The two pinned authorization lists pass unchanged.

```sh
cd ee/temporal-workflows
../../node_modules/.bin/vitest run --config vitest.no-docker.config.ts \
  src/workflows/__tests__/sla-ticket-workflow.test.ts \
  -t 'replays a pre-exact-threshold history' --maxWorkers=1 --coverage.enabled=false
```

**1 selected test passed, 15 excluded by the name filter.** It bundles the actual worker and
replays the recorded history with the real Temporal replay worker, without a live Temporal
server. Combined unique total: **11 files, 145 tests passed**.

Negative control: temporarily set the worker's recovery input to undefined and ran only
`preserves a resumed deadline.*active`. The assertion of the worker response deadline failed:
expected `2026-04-28T23:10:00.000Z`, received `2026-04-28T23:20:00.000Z`. These are synthetic
fixture times. The original implementation was restored immediately; no negative-control edit
is part of the diff. This proves the suite detects the worker divergence, not only unchanged
rows or mocked call counts.

Main integration and narrow merge checks:

- The host completed the merge. `git rev-list --count HEAD..origin/main` is zero and read-only
  `git ls-remote origin refs/heads/main` agrees with local `origin/main` at `3812dd10f6`. This
  supersedes the historical 49-commit merge blocker above. #4523's escalation behavior is retained.
- `npm run generate:artifacts` succeeded: both OpenAPI editions, MCP/chat registries and
  pseudo-locales regenerated byte-for-byte. `node scripts/ci/artifact-drift.mjs --no-generate`
  reports clean, zero drift, additive versus HEAD. No generated changes need hand-merging.
- Main's newest CE migration is `20261124000000_create_client_portal_notices.cjs`; its newest
  EE migration is `20261120120000_add_stripe_catalog_account_settings.cjs`. The card's three
  `20261124120000`/`120100`/`120200` migrations still sort after them. `npm run lint:migrations`
  reports zero violations, 22 annotations honoured, zero undecided/stale annotations.
- Focused code review confirms the previously repaired TicketService result/count category
  filtering still calls the tenant-scoped standard matcher; the creation subscriber still awaits
  stage publication after commit and forwards workflow provenance; the board help button still
  has `board-type-help-button`. No changes to those accepted repairs were needed.
- No browser or new production build: no screen changed. Earlier accepted production-build,
  switch-dialog and light/dark evidence is reused. Full suites/CI watching, dependency install,
  full package rebuild and slot migration/restart were not repeated under the latest scoped
  repair instruction and repository-only boundary. The merge changes neither dependency manifest
  nor lockfile. Pipeline runtime acceptance remains separate; no live PostgreSQL/Citus/Temporal
  or merged-slot acceptance is claimed.

No external resources, production actions, agents, scheduled work, stash, external PR mutation
or push were created. In-memory fixtures close in test cleanup. PR_BODY is the local PR text.


## Scoped repair handoff verification (mc15, 2026-11-25)

This continuation began with the Temporal recovery patch above already present and uncommitted
in twelve files. Reviewed and preserved that patch, including F129/T289 and its plan updates.
The implementation, not just a mock of its output, carries the committed SLA clock through the
service, dispatcher and enterprise adapter into the workflow. No additional product defect was
found in this review. The worker retains both merged escalation replay markers; recovery has no
effect on old workflow inputs. The accepted REST result/count category predicate, awaited stage
publication and board-type help id are still present. No unrelated product fix was introduced.

Fresh focused checks:

- From `server`, `../node_modules/.bin/vitest run
  src/test/unit/sla/slaSubscriber.pauseRecovery.test.ts
  src/test/unit/sla/slaSubscriber.test.ts
  ../packages/sla/src/services/__tests__/slaService.test.ts
  ../packages/sla/src/services/__tests__/slaBackendSignals.test.ts
  ../packages/sla/src/services/__tests__/slaPauseService.test.ts
  ../packages/sla/src/services/__tests__/slaBackendIntegration.test.ts
  ../packages/sla/src/services/__tests__/slaCeLifecycle.test.ts
  --maxWorkers=1 --coverage.enabled=false`: **7 files, 109 tests passed**.
- From `ee/temporal-workflows`, `../../node_modules/.bin/vitest run
  --config vitest.no-docker.config.ts src/workflows/__tests__/sla-ticket-workflow.test.ts
  -t 'replays a pre-exact-threshold history' --maxWorkers=1 --coverage.enabled=false`:
  **1 selected test passed**, 15 unrelated cases excluded. The real replay worker bundled and
  replayed the history successfully, then stopped; no live Temporal service was created.
- From `server`, `../node_modules/.bin/vitest run
  src/test/unit/api/ticketService.standardCategories.test.ts
  ../packages/tickets/src/components/settings/BoardsSettings.boardTypeSwitch.test.tsx
  -t 'T277|T279' --maxWorkers=1 --coverage.enabled=false`:
  **2 files, 12 tests passed**, six unrelated editor cases excluded.
- Total: **122 tests in ten files passed**. These focused checks do not stand in for CI or the
  full second-board database suite. Earlier accepted production-build and browser evidence is
  reused. No screen changed, so no browser load was needed. The prior missing-clock observation
  remains unisolated, with no new product claim or repair attributed to it.

Main moved again after the prior host integration. The earlier zero-behind statement described
that run only: local `origin/main` and `git ls-remote origin refs/heads/main` now agree at
`7ead18eb06`, with **20 commits absent from HEAD**. Their diff is billing/pricing scope and its
locales/tests, outside the recovery patch. A requested `git merge origin/main` failed before
applying changes with:

```
fatal: update_ref failed for ref 'ORIG_HEAD': cannot lock ref 'ORIG_HEAD':
Unable to create the parent checkout worktree's ORIG_HEAD.lock: Operation not permitted
```

Per the operator, no Git metadata write was retried and no permission change was requested.
This also prevents the requested commit here. Mission Control must commit the reviewed repair
and merge current main from the host while preserving the existing work. The remaining merge
and its verification are blocked, not passed. No merged-slot runtime acceptance is claimed;
install/rebuild/migrate/restart, full ITIL/i18n suites and CI watching were not repeated under
the scoped-repair instruction. The PR body is updated locally, not posted externally.

Suggested host repair commit (before the separate main merge):

```
Preserve committed clocks in Temporal recovery

Carry the stored SLA start, deadlines, pause state and response completion
through backend recovery into Temporal. Exercise the real workflow with
recovered inputs and retain legacy history replay behavior.

The White Rabbit resumes his clock without losing a minute. 🐇 🕰️
```

No external resources, production actions, agents, scheduled follow-ups, stash or push were
created. SQL fixtures used in-memory databases and closed them during test cleanup.

## Scoped review repair: stale ticket response levels (mc15, 2026-11-25)

The latest review names two open findings; earlier groups and repairs stay accepted. Confirmed
the reported locations at this round's starting HEAD `05f66505e0`: REST `TicketService.ts:786`
and `:1018`, and `ticketActions.ts:3081`, selected `t.*` without replacing the legacy level.
That contradicted D8/F066 even though the existing optimized list and event paths were correct.
The order of work was the reader correction, behavioral response tests, focused verification,
then the main/commit handoff. No accepted group was rebuilt or reinterpreted.

Changes:

- `TicketService.list` and `getById` select the existing `pri` join's `itil_priority_level` after
  `t.*`, replacing the legacy value, including with null. `getTicketById` adds a tenant-scoped
  left join to priorities and the same projection. Missing/foreign-only priorities keep the
  ticket readable and produce null. There is no name lookup, priority fallback, data migration
  or write to priority, Impact or Urgency. The list's explicit field-selection contract is
  unchanged (it does not expose the level).
- `server/src/test/unit/api/ticketItilLevel.responses.test.ts` (T290/F066, `impact-urgency`)
  invokes all three real readers against in-memory SQL, then serializes the projected response.
  It covers a stored 1 and a stored null with a renamed P5 priority; a custom priority; missing,
  absent and foreign-only priorities; duplicate ids in a different tenant; field redaction; and
  unchanged stored assessment values. Authentication/authorization outcomes are supplied; the
  priority queries, tenant joins, projection and action transaction run for real. PostgreSQL
  integer casts and DISTINCT ON on the empty phone fixture are adapted for SQLite, so this does
  not claim PostgreSQL/Citus or phone-ranking coverage. All fixtures close in cleanup.
- PRD, F066, T290 and the local PR body now name these reader behaviors explicitly. Existing
  implementation flags and commit groups are retained: 146 features and 290 tests, all marked
  implemented with a commitGroup. No new feature or decision was invented.

Fresh verification (from `server`, with `../node_modules/.bin/vitest run`,
`--maxWorkers=1 --coverage.enabled=false`):

1. `src/test/unit/api/ticketItilLevel.responses.test.ts`,
   `src/test/unit/api/ticketService.standardCategories.test.ts`,
   `src/test/unit/api/ticketService.avatarUrls.test.ts`,
   `src/test/unit/itilImpactUrgencyContract.test.ts`,
   `../packages/tickets/src/actions/ticketActions.ticketOrigin.test.ts`, and
   `../packages/tickets/src/actions/ticketActions.authorizationNarrowing.test.ts`:
   **6 files, 58 tests passed**.
2. `src/test/unit/api/ticketServiceDetailTenantScoped.contract.test.ts`,
   `src/test/unit/api/ticketListTenantScopedAuth.contract.test.ts`, and
   `src/test/unit/product/readAuthorizationCoverage.contract.test.ts`:
   **3 files, 7 tests passed**.
3. Negative control: temporarily removed only the three derived-level selects and ran the new
   response suite with `-t 'returns 5 for legacy'`. All **6 selected cases failed**, 15 unrelated
   cases were excluded, exit 1. The corrected files were restored in `finally`. The initial
   fixture run also exposed missing user-directory columns in the new test schema; those were
   added before the successful run above. Neither failure is described as pre-existing.
4. After restoring the fix and explicitly narrowing the fixture's nullable REST detail result,
   the complete response suite passed again: **21 tests**, no exclusions.
5. `node scripts/guard-ticket-board-field-rules.mjs` passed; `git diff --check` passed.

Code review: both REST priority joins already enforce tenant scope; the action's new join uses
the same facade. It is a display/read projection in an already allow-listed module, not a new
picker or bypass of shared write rules. No schema, generated artifact, locale, shared package,
SLA or browser code changed. The earlier REST standard-category result/count repair is covered
by the 11 passing cases above; accepted SLA recovery and board-help work is preserved. No
browser check, full suite, CI polling, rebuild, migration or slot restart was needed for this
scoped repair. The unisolated missing-clock observation receives no new product fix or claim.

Outstanding integration gate: `git ls-remote origin refs/heads/main` again returned
`7ead18eb06fd7e4704e5caece1798688af21dcc7`; local `origin/main` agrees and
`git rev-list --left-right --count origin/main...HEAD` returned `20 76`. The prior merge attempt
failed creating the parent checkout's `ORIG_HEAD.lock` with `Operation not permitted`, as
recorded above. Per the operator, this round did not retry Git metadata writes or change
permissions. Mission Control must commit these finished changes and merge current main from
the host. Main integration and merged-slot acceptance remain **blocked, not passed**. The
requested clean committed tree therefore requires that host handoff; all working changes belong
to this completed response repair. No external resources, production actions, stash, agents,
scheduled follow-ups or push were created.

Suggested host commit:

```
Fix derived ITIL levels in ticket responses

Read REST and action ticket levels from the tenant-scoped priority instead
of the legacy ticket column. Cover stale and null values, missing priorities,
tenant isolation and response redaction with behavioral SQL tests.

Alice finds P5 behind the right priority door. 🐇 🚪
```


## Scoped review repair: category entry points (mc15, 2026-11-25)

Started at `eb6a5741ba` with a clean tree. The latest four findings, rather than the accepted
16-group implementation, define this round. Confirmed the reported category import permission
gap, onboarding manual insert without board/parent checks, and untranslated reference-data
deletion message. The PRD's R2/category authorization rules already require the fixes; no
settled decision or migration changed. Work order: confirm findings, repair category entry
points, exercise actions/SQL/rendering, review the diff, update accounting and hand off Git.

Changes:

- `packages/reference-data/src/actions/referenceDataActions.ts`: category imports require
  `ticket_settings:update` before opening persistence, matching ordinary category creates.
  The standard-category deletion refusal carries the existing namespaced `standardLocked`
  key in the deletion envelope. Other data types retain their current permission behavior.
- `packages/onboarding/src/actions/onboarding-actions/onboardingActions.ts`: manual categories
  require the same category permission in addition to workspace setup. The transaction locks
  the tenant's destination board and refuses ITIL, missing or foreign-only destinations.
  `findCategoryParentBoardProblem` checks parent existence and tenant/board ownership before
  insertion. A rule failure throws inside the transaction and returns keyed error metadata
  outside it, preserving rollback of preceding default/category changes. Already imported
  categories are skipped exactly as before.
- `packages/onboarding/src/components/steps/TicketingConfigStep.tsx`: loads the ticket translation
  namespace and translates keyed category deletion messages before passing them to
  `DeleteEntityDialog`. Its existing keyless deletion results retain their current behavior.
  The new paths reuse keys present in every locale; no new text or controls were added.
- `referenceDataImport.test.ts` exercises denied imports before any persistence and authorized
  custom imports. `onboardingCategoryRules.test.ts` invokes the real onboarding action and
  reference-data deletion over tenant-scoped SQL, covering board kind, missing/foreign boards,
  parent ownership, rollback, valid roots/children, imported ITIL rows and standard parent/child
  deletion metadata. Persistence uses in-memory SQLite with PostgreSQL `FOR UPDATE` syntax
  stripped, so it proves query/transaction behavior, not PostgreSQL row-lock concurrency.
- `ticketingConfigStepImportDialogs.test.tsx` now renders the real deletion dialog and verifies
  the Spanish refusal after attempting to remove a standard child. i18next loads the actual
  Spanish ticket resource. The server action envelope and client rendering are each exercised;
  this does not claim a live-browser or Next server-action transport run.
- The permission coverage contract required removing the now-stale pins for
  `importReferenceData` and its `importServiceTypes` caller. Its documented heuristic follows
  calls without distinguishing argument-dependent branches: this removal does not claim that
  service-type imports gained a permission gate. That unrelated path was not changed.
- PRD, F045/F046/F048/F141, T291–T293 and PR_BODY reflect the repair. All 146 features and 293
  tests carry `commitGroup` and are marked implemented. The new cases belong to category-rules;
  groups 4–6 remain together on this branch. No stubs or tests marked done without behavior.

Fresh verification, from `server` using `../node_modules/.bin/vitest run` with
`--maxWorkers=1 --coverage.enabled=false`: **107 tests passed across 11 focused files**.

1. `src/test/unit/onboarding/onboardingCategoryRules.test.ts` (12),
   `src/test/unit/onboarding/onboardingTicketPriorityOrder.test.ts` (1),
   `src/test/unit/onboarding/onboardingSetupAccess.test.ts` (37),
   `../packages/onboarding/src/actions/onboarding-actions/onboardingActionsTicketingTenantScoped.contract.test.ts` (1),
   `src/test/unit/itilCategoryOwnership.test.ts` (11),
   `../packages/reference-data/src/actions/referenceDataImport.test.ts` (19), and
   `../packages/reference-data/src/actions/__tests__/referenceDataActions.boardImportAuthz.test.ts` (4):
   **85 passed**, no exclusions.
2. `src/test/unit/onboarding/ticketingConfigStepImportDialogs.test.tsx`: **10 passed**,
   including Spanish rendering of the standard-subcategory refusal in the real dialog.
3. `src/test/unit/product/readAuthorizationCoverage.contract.test.ts`: **5 passed**;
   `src/test/unit/itilCategoryStrings.contract.test.ts`: **3 passed** (every locale).
4. `src/test/unit/product/permissionCoverage.contract.test.ts`: **4 passed** after removing the
   two stale pins named above. The initial failure reported precisely those two entries.
5. `node scripts/guard-ticket-board-field-rules.mjs` and `git diff --check` passed.
   JSON accounting: no missing commit groups, false implementation flags or duplicate ids.

Initial new-fixture failures were corrected before the passing run: mixed omitted/null fixture
columns emitted unsupported SQLite multi-row DEFAULT syntax, and the fixture omitted the
`is_from_itil_standard` column selected by the shared parent loader. These were test setup
errors in this round, not pre-existing failures. One command also used a repository-relative
fixture path while its working directory was `server`; the edit was then applied to the correct
file. None of these failures is hidden or claimed as product behavior.

Code review: all added persistence reads use the tenant facade; parent checks use the existing
shared rule, and the board kind check uses category_type so legacy mixed boards keep their
existing category semantics. Permission rejection occurs before persistence. Rule rejection
throws inside the owned transaction, preventing partial setup. The only category reference-data
delete caller is the wizard; it explicitly loads the namespace and preserves the deletion
response shape. Shared source, migrations, generated artifacts, priorities, ticket assessments
and SLA code are untouched. Prior REST result/count, SLA recovery/timing/provenance, derived
response-level, board-help, production-build and theme/switch evidence is retained. No browser
check, full suite, build, installation, migration, dev restart or CI monitoring was repeated under
the scoped-repair instruction. The unisolated missing-SLA-clock observation gets no new fix.

Main/commit handoff remains unresolved: read-only `git ls-remote origin refs/heads/main` returned
`7ead18eb06fd7e4704e5caece1798688af21dcc7`, matching local origin/main;
`git rev-list --left-right --count origin/main...HEAD` returned `20 77`.
The earlier merge could not create the parent checkout's `ORIG_HEAD.lock` (`Operation not
permitted`). The operator explicitly assigns Git metadata failures to the host and forbids
retrying them. No merge, staging, commit or permission write was retried this round. Mission
Control must commit these completed category changes, merge main while preserving the accepted
work, and perform the merged-slot checks. Main integration is **blocked, not passed**. The
working tree therefore contains the finished repair for the host to commit; nothing was pushed.

Suggested host commit:

```
Close category mutation gaps in onboarding

Require category import permission, validate onboarding board and parent
ownership, and translate standard-category deletion refusals. Exercise
these paths with action, SQL and rendered-dialog regressions.

Alice checks the category key before opening the board door. 🗝️ 🚪
```

No agents, scheduled follow-ups, stashes, external resources or production actions were used.
In-memory SQL fixtures closed during test cleanup; there is nothing outside the worktree to remove.

## Scoped review repair: import atomicity and refusal feedback (mc15, 2026-11-25)

The latest review of `f2ffb7755c` supersedes broader verification requests for this round.
Original groups 1–16 and the accepted operator corrections stay in place. The two newly
reported defects were confirmed at the cited call sites before editing:

- `referenceDataActions.ts:597` called the registered board lifecycle inside the import's
  transaction, but its catch at line 618 converted every setup exception to a skipped item.
  `boardCreateCore.ts:185` inserts before ITIL setup at line 226, so an application-level
  priority-name collision could commit a partial board. The board branch now rethrows.
  The transaction rolls back the entire batch, including earlier boards, partial priority/SLA
  setup and queued creation events. Explicit skips and preflight duplicate handling are unchanged.
  This chooses the review's allowed whole-import rollback rather than a savepoint whose event
  hooks could outlive a failed item. No change to the common create core was needed.
- `TicketingConfigStep.tsx:623` ignored the returned category permission envelope and its catch
  only logged exceptions. It now checks both returned error shapes before recording success,
  sends refusals through the existing `handleError`, and keeps the target, selection and dialog
  intact. Thrown exceptions use a new translated fallback. Each attempt clears any old success
  result. All shipped language packs and generated pseudo-locales carry the key; Spanish uses
  usted. The existing controls and their ids are unchanged.

Plan accounting: F111 and F141 now state these failure semantics explicitly. T294 and T295
were added under their existing `board-lifecycle` and `category-rules` groups and marked only
after their behavioral checks passed. T194's unregistered-creator assertion now expects rejection
instead of a skipped item; its successful import parity assertions remain. The PRD documents
the same behavior. There is no new architectural deviation or migration.

### Testing for this repair

From `server/`:

```
npx vitest run --config vitest.config.ts \
  src/test/unit/itilBoardImportAtomicity.test.ts \
  src/test/unit/itilBoardPriorityErrors.test.ts \
  src/test/unit/itilReviewBoardLifecycle.test.ts \
  src/test/unit/onboarding/ticketingConfigStepImportDialogs.test.tsx \
  ../packages/reference-data/src/actions/referenceDataImport.test.ts \
  ../packages/reference-data/src/actions/__tests__/referenceDataActions.boardImportAuthz.test.ts \
  --coverage.enabled=false
```

Result: **6 files, 52 tests passed**. The final UI-only rerun passed **14/14** in 2.49 seconds.
The first draft of the new UI fixture clicked an already auto-selected category, preventing
submission; giving it an existing category made selection explicit. No case was removed.

- `itilBoardImportAtomicity.test.ts` runs the actual importer, startup registration, shared
  create core, ITIL priority seeder and transaction wrapper against connectionless SQL.
  Collision tests cover a single board and a batch with a preceding completed board and partially
  seeded priorities. A later injected SLA setup failure proves its partial writes roll back too.
  Successful custom imports still commit with the fitting default and one final-row event.
  Unregistered creation rejects without writes; foreign-tenant rows remain untouched.
- The rendered onboarding suite uses the real error handler and toaster. Permission and action
  envelopes, missing-board and ITIL-board exceptions are visible; no false success is rendered;
  target/selection remain; retry succeeds; a subsequent failure clears an earlier success panel.
  The permission fixture uses the actual Spanish locale message.
- `node scripts/generate-pseudo-locales.cjs`: regenerated the two pseudo-locale keys.
- `node scripts/validate-translations.cjs`: **0 errors, 0 warnings**.
- `node --test tools/i18n/tests/glossary.test.mjs tools/i18n/tests/template-parity.test.mjs`:
  **38 passed, 0 failed**.
- `node scripts/guard-ticket-board-field-rules.mjs`: **passed**.
- `git diff --check`: **passed**.

Review after the focused checks confirmed that only board failures bypass the import's old
catch; other import kinds keep their existing behavior. No shared-module, migration, schema,
SLA delivery, API or registry change was made. Production build and PostgreSQL/Citus integration
checks were not repeated; connectionless SQL does not prove Citus routing or locking. The changed
T194 integration expectation is additionally exercised by the connectionless regression, while
the full integration suite remains for the pipeline. No browser was driven: the outstanding main
integration prevents merged-slot acceptance, and the affected UI interaction is rendered here.
The previous missing-clock observation remains unisolated and receives no speculative fix.

### Required host integration and commit handoff

Read-only `git ls-remote origin refs/heads/main` returned
`7ead18eb06fd7e4704e5caece1798688af21dcc7`, matching local `origin/main`.
`git rev-list --left-right --count origin/main...HEAD` returned `20 78`.
The earlier `ORIG_HEAD.lock` / `Operation not permitted` error is still host-owned. The latest
operator instruction forbids retrying Git metadata writes, so no merge, staging, commit or
permission write was retried. Nothing was pushed and no PR was opened or updated.

Mission Control must commit this completed repair, merge main preserving the accepted work,
then run the required merged-artifact and slot install/build/migrate/restart checks. Main
integration and merged-slot verification remain **blocked, not passed**; implementation flags
are not acceptance evidence for that outstanding requirement. This section supplies the actual
Testing results for the host's PR-body update; it adds no new production or browser claim.

Suggested host commit:

```
Fix import rollback and refusal feedback

Roll back board imports when lifecycle setup fails, including earlier
items and queued events. Keep category-import refusals visible in
onboarding with selections intact, and cover rollback and retry behavior.

Alice keeps unfinished boards behind the rollback door. 🚪 🗝️
```

All work ran in this session, without agents, schedules, stashes, external resources or
production actions. Connectionless fixtures closed during cleanup. Only completed repair files
remain for the host commit; temporary local test logs were removed.

## Scoped review repair: KB selection and REST parity (mc15, 2026-11-25)

Reviewed the four plan files and the findings against committed HEAD `651275cfd1`.
Original groups 1–16 and accepted operator repairs remain in place. The cited paths still
held: `kbArticleActions.ts:681` discarded grouping aliases, `KnowledgeBasePage.tsx:120/227`
passed the reduced list directly to the editor, the editor retained the saved id at line 178,
and CustomSelect required an exact option at line 215. REST KB line 218 applied exact-id
filters to both queries. Reference-data deletion line 725 omitted a key for permission denial.
Work order was confirmation, the three scoped code repairs, behavioral checks, diff review and
plan/PR-body accounting. No settled decision or migration was changed.

Changes:

- `kbArticleActions.ts` now returns the shared grouping helper's aliases with each representative
  as `aliasIds`. The query still scopes both category and parent to the tenant. Same-named custom
  rows stay separate. `KBArticleEditor.tsx` resolves only its select's displayed value through
  those aliases, preserving its original form category id. Loading and unrelated metadata saves
  never rewrite the article's category; deliberate category selection still works. The touched
  select has the kebab-case id `kb-editor-category`. No change to KnowledgeBasePage is needed:
  it already passes the entire options array through without remapping.
- `KbArticleService.ts` applies `sameCategoryOrStandardCopy` to both data and count queries,
  passing the request tenant and the appropriate table alias. Existing read-authorization scope,
  other filters, sorting and pagination remain in place. This includes retained migration
  identities exactly as the web filter does; it introduces no new writer or API field.
- `referenceDataActions.ts` supplies `features/tickets:errors.category.deleteDenied` for the
  permission refusal. The existing wizard translation boundary now renders that message before
  passing it to DeleteEntityDialog. All shipped locale packs include the key and pseudo-locales
  were regenerated. Spanish uses the impersonal form, with no informal address.
- F045/F146, T296–T298, the PRD and PR_BODY describe the repair under the existing category-rules
  and category-filters groups. All 146 features and 298 tests have implemented flags and commit
  groups; no accepted group or previous test was removed.

Focused checks, from `server`, with `../node_modules/.bin/vitest run --config vitest.config.ts
--maxWorkers=1 --coverage.enabled=false`:

| File | Passed |
| --- | ---: |
| `../packages/documents/tests/kbArticleStandardCategories.test.ts` | 3 |
| `../packages/documents/src/components/kb/KBArticleEditor.test.tsx` | 10 |
| `src/test/unit/api/kbArticleService.standardCategories.test.ts` | 7 |
| `src/test/unit/api/kbArticleServiceTenantScoped.contract.test.ts` | 2 |
| `src/test/unit/onboarding/onboardingCategoryRules.test.ts` | 13 |
| `src/test/unit/onboarding/ticketingConfigStepImportDialogs.test.tsx` | 15 |
| `src/test/unit/itilCategoryStrings.contract.test.ts` | 3 |

Total: **53 passing tests across seven files**, no skipped cases. The first editor run had one
failure and an unhandled `target.hasPointerCapture is not a function`: unlike its previous stub,
the real Radix select needs browser pointer APIs absent from jsdom. Adding the existing test
convention's pointer/focus shims fixed it. The editor suite was rerun and passed all ten cases,
including after strengthening initial saved-alias coverage; the other six files passed initially.
The SQL fixtures execute real Knex queries over in-memory SQLite and close on cleanup. They cover
result/count pagination, retained identities, same-id foreign categories/documents, caller read
scope and custom categories, but do not claim PostgreSQL/Citus routing or locking verification.

Additional checks:

- `node scripts/generate-pseudo-locales.cjs`: regenerated the new key; no unrelated locale diff.
- `node scripts/validate-translations.cjs`: **0 errors, 0 warnings**.
- `node --test tools/i18n/tests/glossary.test.mjs tools/i18n/tests/template-parity.test.mjs`:
  **38 passed**.
- `node scripts/guard-ticket-board-field-rules.mjs`, JSON plan accounting and `git diff --check`:
  **passed**.

Diff review confirmed that selection resolution changes display only; the page preserves aliases;
the REST predicates are ANDed within both authorized queries; and permission denial reaches the
existing localized wizard dialog without deleting. No shared-source, migration, SLA, ticket,
priority, schema or generated-registry changes were made. Prior production-build, board-switch,
theme, REST ticket and SLA recovery evidence is retained as historical, not claimed as a new run.
No full suite, browser, install/build/migrate/restart or CI monitoring was repeated under the
scoped-repair instruction. The previous missing-clock observation remains unisolated.

Main and Git handoff are still outstanding. Read-only `git ls-remote origin refs/heads/main`
returned `7ead18eb06fd7e4704e5caece1798688af21dcc7`, matching local origin/main;
`git rev-list --left-right --count origin/main...HEAD` returned `20 79`.
The recorded `ORIG_HEAD.lock: Operation not permitted` is host-owned. The operator forbids
retrying Git metadata writes or changing permissions, so no fetch, merge, stage or commit was
retried. Mission Control must commit these completed changes, merge main preserving accepted
work, and perform dependent artifact regeneration and merged-slot verification. Main integration
is **blocked, not passed**. The local PR_BODY includes the actual results for the host; no remote
PR was opened or edited and nothing was pushed.

Suggested host commit:

```
Fix KB category identity and filter parity

Preserve grouped category aliases for saved article selections and use
tenant-scoped standard matching for REST KB results and counts. Localize
revoked category-delete permission and cover all three paths in tests.

Alice follows Hardware's aliases through the category door. 🗝️ 🚪
```

All work ran in this session without agents, schedules, stashes, external resources or production
actions. The completed repair remains in the worktree for the host commit.


## Scoped review repair: concurrent ITIL board creation (mc15, 2026-11-25)

Started clean at host merge `7b9f64c80a`, whose second parent is current tracked main
`7ead18eb06`. `git rev-list --count HEAD..origin/main` returned **0**. This supersedes the
historical main-integration blocker above; the operator explicitly accepted the host merge.
The four plan files retain all sixteen accepted groups. The latest review references held:
`itilSlaService.ts:44/66` checked then inserted without serialization, and the old T085 at
`itilCategoryBoardRules.integration.test.ts:535` seeded categories on already-created boards.
That test contradicted its promised concurrent-create behavior. Work stayed on this finding.

Changes and review:

- `packages/sla/src/services/itilSlaService.ts` now acquires a transaction-scoped PostgreSQL
  advisory lock keyed by the tenant and the ITIL-policy operation before reading the flagged
  policy. It follows the existing SLA lock convention. The lock covers the absent-policy case,
  thresholds and target top-up, and remains held through commit or rollback. The next creator
  reads the committed policy and targets instead of racing the unique index. Policy matching,
  target preservation, explicit board policies and D1/D6 assignment rules are unchanged.
- T085 calls the actual `createBoardCore` → shared `createBoardRecord` → ITIL configuration →
  registered real SLA service on two PostgreSQL connections. Five ITIL priorities already exist.
  One transaction remains open while the other enters setup; `pg_blocking_pids` proves overlap
  before the first commits. The cases start with no flagged policy, or with an existing policy
  missing a target and holding an edited target. Both boards commit with separate full category
  and status sets, one default status each, the level-3 default priority and the same single
  flagged policy. Targets and thresholds have no duplicates, edited targets stay byte-for-byte,
  a pre-existing board keeps no SLA, and category reseeding stays idempotent.
- The suite mocks event publication only at the external boundary and cleans up its SLA rows and
  global hook. Database transactions, locks, the migrated unique index and all setup functions
  are real. No in-memory database stands in for concurrency.
- F125/F126 and T085 now describe the concurrency guarantee; T085 retains its category-rules
  commit group and adds the two SLA feature references. The PRD records the same requirement.
  All **146 features and 298 tests** remain implemented with commit groups. No accepted feature,
  test or migration was removed, and no new deviation was introduced.
- Review confirmed the REST TicketService result/count predicate still uses tenant-scoped
  `sameCategoryOrStandardCopy`, the help button still has `board-type-help-button`, and the
  committed timing fields still reach the Temporal adapter and workflow. Neither this repair
  nor the host merge changes the prior timing implementation. There is no speculative fix for
  the separate missing-clock observation.

Verification used only the isolated `repro-pg-mc15` container (`postgres:16-alpine`), with database
`itil_concurrency_test_mc15`, template cloning disabled and environment-only fixture secrets.
No shared database, running app, production system or browser was accessed. The initial fixture
connection failed with `password authentication failed for user "postgres"` because the secret
provider preferred a local file over DB_PASSWORD_ADMIN; selecting environment-only test secrets
fixed the harness configuration without changing product code.

From `server/`, with DB_HOST/DB_PORT and both database users/passwords set for that container,
TEST_DB_NAME=itil_concurrency_test_mc15 and TEST_DB_TEMPLATE_CLONE=0:

```sh
../node_modules/.bin/vitest run --config vitest.config.ts \
  src/test/integration/itilCategoryBoardRules.integration.test.ts \
  src/test/integration/itilSlaPolicy.integration.test.ts \
  src/test/unit/itilSlaContract.test.ts \
  src/test/unit/sla/slaSubscriber.pauseRecovery.test.ts \
  --coverage.enabled=false
```

Result: **4 files, 57 tests passed**, no skipped cases (29 category rules, 9 SLA policy,
9 SLA contracts, 10 pause/recovery timing). Duration: 77.30 seconds. Both integration suites
bootstrapped the merged repository's migrations on disposable PostgreSQL. No Citus routing or
new production-build/browser acceptance is claimed.

Negative control: temporarily removed only the new lock and ran `-t 'T085.*false'` against the
same isolated PostgreSQL setup. The second real board create failed with **23505**,
`duplicate key value violates unique constraint "sla_policies_tenant_itil_standard_unique"`.
The lock was restored before the successful four-suite run. This proves the regression detects
the exact review finding. The earlier focused run also passed both T085 cases.

`node scripts/guard-ticket-board-field-rules.mjs`, JSON accounting and `git diff --check` passed.
No shared source, API schema, registry, migration, locale or UI changed, so package rebuild,
artifact regeneration, i18n, production build and browser tours were not repeated under the
latest scoped-repair instruction. Earlier accepted production-build, switch and theme evidence
is reused as historical evidence. CI was neither started nor watched. All work was done in this
session without agents, scheduled follow-ups or stashes; nothing was pushed or published.

Cleanup and commit handoff: `docker rm -f -v repro-pg-mc15` removed the disposable container,
its database and volume; the subsequent container-name check returned no rows. Temporary test
logs in this worktree were deleted. The requested `git add` attempt failed with
`Unable to create .../.git/worktrees/alga-psa-mc15/index.lock: Operation not permitted`.
No Git metadata write was retried and no permission setting was changed. The seven completed
repair files remain unstaged for Mission Control to commit from the host; the permission failure
does not invalidate the completed implementation and checks. Nothing was pushed.

Suggested host commit:

```
Serialize concurrent ITIL SLA setup

Lock tenant-wide SLA initialization through transaction completion so
concurrent board creates share one policy and preserve edited targets.
Exercise real overlapping board creates and record focused verification.

Alice lets both boards through one SLA door. 🚪 🗝️
```


## Scoped review repair: category Settings refusals (mc15, 2026-11-25)

The two current findings were confirmed at `CategoriesSettings.tsx:319/326` (discarded import
results), `ticketCategoryActions.ts:797/896` (unkeyed deletion refusals), and the unchanged
`DeleteEntityDialog` message display. The four plan files retain the accepted sixteen groups;
this round completes the category-rules error boundaries without revisiting decisions or
accepted deviations. No plan/code contradiction required a scope change.

- `CategoriesSettings.tsx` now handles the returned error after either import call, before any
  success toast, refresh or state reset. Selection, target and conflict choices remain available
  for retry. Existing thrown-error handling stays in place.
- `ticketCategoryActions.ts` adds `ActionResultMessageKey` to category deletion results and
  returns the existing `standardLocked` and `deleteDenied` keys. Settings translates keyed
  messages at the deletion-dialog boundary, covering both validation and delete responses.
  The wrapper does not translate plain deletion `message` fields, so the UI boundary is needed.
  No permission, dependency, forced-delete or persistence rule changes.
- `itilCategorySettingsErrors.test.tsx` renders Settings, real toasts and the real deletion dialog.
  Four import cases cover permission/action envelopes with and without conflicts, no false
  success/refresh, retained state, identical retry arguments and resetting only after success.
  Three Spanish deletion cases cover standard preflight, standard delete-time refusal and
  revoked permission after preflight, with no remaining confirm-delete action.
- `itilCategoryOwnership.test.ts` calls the actual deletion actions over in-memory SQL: denied
  permission and standard parent/child protection return keys and leave all rows untouched,
  including forced standard deletion. UI shells/actions are mocked only in the rendering suite;
  the action suite executes its queries and closes its SQLite fixture.
- F045/F141 and T299–T300 describe this repair in category-rules. PRD and the local PR_BODY
  record it. Existing keys already exist in all ten locales; no strings, controls or schema are
  added. All 146 features and 300 tests retain implemented flags and commitGroup.

Focused verification from `server/`:

```sh
../node_modules/.bin/vitest run \
  src/test/unit/itilCategorySettingsErrors.test.tsx \
  src/test/unit/itilCategoryOwnership.test.ts \
  src/test/unit/itilCategoryStrings.contract.test.ts \
  src/test/unit/onboarding/ticketingConfigStepImportDialogs.test.tsx \
  ../packages/reference-data/src/actions/referenceDataImport.test.ts \
  ../packages/tickets/src/components/settings/__tests__/CategoriesSettings.contract.test.ts \
  --coverage.enabled=false
```

Result: **6 files, 65 passed**, no skipped cases (7 Settings UI, 14 category ownership,
3 locale keys, 15 onboarding UI, 19 reference-data import, 7 existing Settings contracts).
The initial three-file focused run also passed all 24 cases. No test failed or was removed.
`node scripts/guard-ticket-board-field-rules.mjs` and `node scripts/validate-translations.cjs`
passed; translation validation checked ten locales with zero errors and zero warnings.
JSON accounting and `git diff --check` passed.

Final code review traced both returned-error branches through retry and both deletion response
paths to the actual dialog. Translation is keyed and retains a fallback; success state changes
occur only after an accepted import. Prior accepted groups and operator repairs are unchanged.
Read-only `git ls-remote origin refs/heads/main` returned `7ead18eb06fd7e4704e5caece1798688af21dcc7`;
`git rev-list --count HEAD..origin/main` returned 0. Main integration is already satisfied.
No API/shared/build/migration artifacts changed, so no regeneration, install, package build,
migration, slot restart or broad regression run was needed under the latest scoped instructions.
No browser was driven; real rendered component tests provide the changed-scenario checks.
Prior accepted production-build, browser/theme and concurrency evidence remains historical.
The unisolated missing-clock finding was neither attributed to this patch nor changed.

All work ran in this session, without agents, schedules, stashes, external resources, production
actions, pushes or remote PR edits. The local PR_BODY Testing section is ready for the host.

Commit handoff: the single requested `git add` attempt failed with
`Unable to create .../.git/worktrees/alga-psa-mc15/index.lock: Operation not permitted`.
No Git metadata write was retried or permission changed. Mission Control must commit the nine
completed files from the host; this metadata limitation does not invalidate the repair.

Suggested host commit:

```
Fix category settings refusal feedback

Handle failed imports before success or state reset, and translate
category deletion refusals at the Settings dialog boundary. Cover both
import branches and Spanish deletion errors with focused regressions.

Alice keeps the category keys when the door stays closed. 🗝️ 🚪
```


## Scoped review repair: retained categories and inactive boards (mc15, 2026-11-25)

Read the four plan files and confirmed the current review's references before edits:
`ticketCategoryActions.ts:667`, `CategoryService.ts:476`, and `CategoriesSettings.ts:141/378`
contain the three reported boundary mistakes. All sixteen groups were already implemented;
this repair follows the latest scoped instruction and preserves accepted earlier work.
No decision or new migration is required. R2 permits edits of custom rows retained on ITIL;
the original guard treated any supplied board as a new destination even when unchanged.

Changes:

- Web `updateCategory` and REST `updateTicketCategory` compare the submitted board with the
  tenant-scoped stored board before refusing additions to ITIL. Standard-row locks, parent/child
  ownership checks and restrictions on real moves remain intact. Settings keeps the current
  board selectable even when ITIL or inactive, so its visible selection matches the saved row.
- The action error converter attaches the existing `features/tickets:errors.settings.updateDenied`
  key to category update-permission refusals. All four create/update entry points share it.
  Other authorization errors keep their existing behavior; existing deletion/import feedback
  is preserved. The reused key is translated in every locale, including usted-only Spanish.
- Settings retains all board metadata for labels and locking, using a separate active list for
  destinations. Badge identity is only `standard_category_id`; mutability additionally checks
  whether the board currently uses ITIL categories. Inactive ITIL standards remain locked in
  All, while custom rows and standard identities on boards switched to custom remain editable.

Behavioral verification:

- `itilCategoryOwnership.test.ts`: execute the real web/REST updates with in-memory SQL for
  retained parents and children, unchanged board ids and tenant isolation. Renaming succeeds;
  web ordering saves; real moves into ITIL, new categories and standard edits still refuse.
- `itilCategorySettingsMutations.test.tsx`: actual category actions, `withAuth`, localization
  and SQL run behind rendered Settings/Quick Add. Only auth identity/permission and locale
  resolution are stubbed at those boundaries; table/dropdown/select shells are simplified.
  Active/inactive retained rows save name/order without moving. Revoked permission displays
  Spanish, keeps dialogs and data, and emits no success. The legacy create/update actions
  return the same keyed Spanish result. Parent/child badges and locks cover active/inactive
  ITIL/custom boards, including linked rows without legacy flags and custom rows with them.
  Copy/import/add destinations remain active/custom. No external database is opened.
- T095/T096 source pins were replaced by these render cases instead of changing their strings
  to accommodate the refactor. The other Settings contract checks remain structural.
- Existing Settings import/deletion refusal, Quick Add, REST ordering/tenant-scope and locale
  cases also pass. F046/F049/F051 and new T301–T303 record the repaired behavior. The PRD's
  converted/stayed list and local PR_BODY Testing section were updated.

Commands from `server/`:

```sh
../node_modules/.bin/vitest run \
  src/test/unit/itilCategoryOwnership.test.ts \
  src/test/unit/itilCategorySettingsMutations.test.tsx \
  src/test/unit/itilCategorySettingsErrors.test.tsx \
  src/test/unit/itilCategoryStrings.contract.test.ts \
  ../packages/tickets/src/components/settings/__tests__/CategoriesSettings.contract.test.ts \
  src/test/unit/api/categoryServiceDisplayOrder.test.ts \
  src/test/unit/api/categoryServiceTenantScoped.contract.test.ts \
  ../packages/tickets/src/components/__tests__/QuickAddCategory.test.tsx \
  --coverage.enabled=false
```

The combined run passed **8 files, 60 cases**. The rendered mutation suite was then expanded
with the inactive-board edit and a linked category without its legacy flag; its final run passed
**7/7**, giving **61 current passing cases** across the eight files. Initial new-test failures
were fixture-only: SQLite does not accept PostgreSQL per-cell DEFAULT inserts, and the import
button opens a destination dialog rather than being disabled by the list filter. Fixtures now
supply their nullable values explicitly and the test checks the actual destination options.
No failing product behavior was skipped or called pre-existing.

From the repository root, `node scripts/guard-ticket-board-field-rules.mjs` passed and
`node scripts/validate-translations.cjs` checked ten locales with zero errors/warnings.
JSON accounting confirms 146 features and 303 tests, all implemented with commitGroup, and
unique item ids. `git diff --check` passed.

Final review followed the actual Settings payload through the web and REST restrictions and
checked the permission envelope at the real auth boundary. The change preserves prior import
retry/deletion localization behavior. Read-only `git ls-remote origin refs/heads/main` reports
`7ead18eb06fd7e4704e5caece1798688af21dcc7`; `git rev-list --count HEAD..origin/main` is 0.
Main integration is already satisfied; there is no merge to perform.

Plan accounting for this scoped round:

| Step | State | Evidence / files |
|---|---|---|
| 1 core-rules | already done | Shared rules/matrix/seeding unchanged; accepted earlier evidence |
| 2 email-hotfix | already done | Inbound/default localization and authz unchanged |
| 3 test-harness | already done | Existing second-board harness unchanged |
| 4 category-schema | already done | Existing migration/journal/down unchanged; groups 4–6 stay together |
| 5 category-rules | repaired | Category actions, REST CategoryService, CategoriesSettings, T301–T303 |
| 6 category-filters | already done | Standard matching and repaired REST filters unchanged |
| 7 impact-urgency | already done | Clearing and derived response levels unchanged |
| 8 writers-create | already done | Shared writer policy unchanged |
| 9 writers-update | already done | Patch preparation and legacy-edit compatibility unchanged |
| 10 priority-pickers | already done | Accepted behavioral conversions and T180 repair unchanged |
| 11 board-lifecycle | already done | One create, importer, worker and atomicity unchanged |
| 12 board-type-switch | already done | Editor synchronization/help id unchanged |
| 13 sla | already done | Hooks, strict publication/recovery, Temporal timing and concurrency lock unchanged |
| 14 cleanup | already done | Accepted removals unchanged |
| 15 guard | verified | Board-field guard passes; no allow-list expansion |
| 16 docs | updated | PRD, SCRATCHPAD, features/tests lists and local PR_BODY |
| Latest findings 1–3 | repaired | Retained edits, translated permission errors, inactive-board badges/locks |
| Prior operator review items | preserved | Accepted source conversions, migration rollback, main merges, lifecycle, SLA and UI fixes retained |
| Main integration | verified | Remote/tracked main already included in HEAD |
| Browser/build/DB/operator actions | not repeated | Scoped instruction; rendered tests exercise changed UI, historical evidence retained; no API/schema/shared change |

No browser, full build, full 303-entry suite, database migration, live slot mutation or CI
monitoring was performed. The unisolated missing-clock observation remains unisolated and has
no speculative fix here. No external resource, stash, background agent, scheduled follow-up,
production action, remote PR edit or push was created/performed. The pipeline retains full-card
runtime acceptance; this report establishes only this repair's focused checks.

Commit handoff: the one requested staging attempt failed before any index change:
`Unable to create .../.git/worktrees/alga-psa-mc15/index.lock: Operation not permitted`.
No metadata operation was retried and no permission setting was changed. Mission Control must
stage and commit the twelve completed files from the host, including the new rendered suite.
This metadata restriction does not leave any implementation or regression test unfinished.

Suggested host commit:

```
Fix retained ITIL category editing

Allow unchanged board ids on retained category edits, localize permission
refusals, and preserve inactive-board standard badges and controls.
Cover web, REST and rendered Settings behavior with focused regressions.

Alice keeps each category's key on its own board. 🗝️ 🎩
```

## 2026-11-25 scoped review repair — deletion identity, completion recovery, write guard

Read the four plan files and confirmed the review references against this branch. Original
146 features/303 tests all retained their implemented flags and commit groups; the original
sixteen groups and previously accepted gate corrections were not reopened. The three latest
findings were present: board deletion discarded post-deployment standard identities, category
translation returned before checking retained identity for a missing source, close redelivery
recomputed a committed resolution, and the write guard's regex missed callable Knex roots.

Changes:

- `packages/tickets/src/services/boardLifecycle.ts` records an `identity` in the existing
  `itil_category_remap` journal before deleting each unused standard copy. It reuses an existing
  matching identity, respects tenant scope, and commits/rolls back with deletion. No stored view,
  checklist, ticket or workflow reference is re-pointed. In-use categories still remain boardless.
  `shared/lib/tickets/boardFieldRules.ts` now translates from retained identity even if the source
  category no longer exists. Existing SQL predicates and client alias loading need no changes.
- `packages/sla/src/services/slaService.ts` accepts the source close-event id from the subscriber.
  Under the existing ticket SLA lock, it recovers that delivery's stored completion result before
  reading mutable ticket state. First processing saves the result, including completion payload,
  key, recorded time and backend action, in the existing resolution audit row atomically with the
  ticket update. Retry does not update resolution or append another audit entry. A later distinct
  close has its own snapshot; replaying the earlier delivery cannot overwrite it. No migration or
  additional shared resource is required; historical audit rows are not rewritten.
- `scripts/guard-ticket-board-field-rules.mjs` replaces the write regex/window with syntax-tree
  receiver traversal. Callable transactions/Knex, helpers, table/from, generic/multiline roots,
  aliases, quoted/shorthand fields and literal insert arrays are recognized. It cannot associate
  a ticket read with a later unrelated write. Variable payloads remain the documented F136
  contract responsibility; no allow-list exemption was added.

Behavioral verification (all commands from `server`, with `--coverage.enabled=false`):

1. `npx vitest run --config vitest.config.ts src/test/unit/api/boardService.itilDelete.test.ts
   src/test/unit/sla/slaSubscriber.test.ts src/test/unit/itilBoardFieldRulesGuard.test.ts`:
   subscriber 17/17 and guard 34/34 passed; the new deletion case initially failed because the
   predicate schema requires UUID selections. Fixed that fixture, without changing validation.
2. `npx vitest run --config vitest.config.ts src/test/unit/api/boardService.itilDelete.test.ts
   src/test/unit/sla/slaSubscriber.completionRecovery.test.ts
   ../packages/sla/src/services/__tests__/slaService.test.ts
   src/test/unit/itilLiveCategoryMembership.test.ts`: 46/46 passed across four files
   (10 deletion, 4 completion recovery, 29 SLA service, 3 live membership).
3. `npx vitest run --config vitest.config.ts src/test/unit/itilCategoryOwnership.test.ts
   src/test/unit/api/ticketService.standardCategories.test.ts`: 27/27 passed (16 and 11).

Total current passing coverage: **124 tests across eight files**, no skipped tests.
The new completion suite executes the actual subscriber, resolution service, event builder,
transaction and audit persistence, with transport/locks mocked. Met and breached outcomes survive
reopen, changed policy/deadline and retry time; tenant isolation, distinct close ids and rollback
are covered. The deletion suite executes REST deletion, the shared SQL predicate used by views
and checklist rules, workflow translation and client alias loading with no pre-existing journal.
These are portable SQL tests in in-memory SQLite, not claims about live PostgreSQL/Citus locking
or Redis/Temporal transport. Prior integration/concurrency evidence remains historical.

From repository root, `node scripts/guard-ticket-board-field-rules.mjs` passed. The required
`NX_DAEMON=false npm run build:shared` was attempted and failed because Nx tried to create its
workspace-data lock under the read-only parent checkout. The build target in `shared/project.json`
is `tsup`; running `npx tsup` from `shared` succeeded (`ESM Build success in 151ms`). Its temporary
log was removed. No new shared entry point was added, so exports/tsup registration are unchanged.

Final code review checked that runtime identity rows use the migration's supported `identity`
kind (no FK to deleted categories/boards), both recovery lookups carry tenant, category deletion
keeps its existing blockers and retained-row behavior, and audit snapshot recovery happens before
any mutable-ticket calculation. Existing stage-entry/Temporal timing and strict post-commit
publication are preserved. No new migration, API surface, UI string or visual flow changed.

Main integration and commit handoff:

- `git fetch origin main` succeeded; tracked main is `d4bbf6a82c` and contains 40 commits not in
  this branch. `git merge --no-edit origin/main` failed before merge work:
  `fatal: update_ref failed for ref 'ORIG_HEAD': cannot lock ref 'ORIG_HEAD': Unable to create
  .../.git/worktrees/alga-psa-mc15/ORIG_HEAD.lock: Operation not permitted`.
- Per the operator instruction, no Git metadata operation was retried and no permission setting
  was changed. There was no staging, commit, push or remote PR edit. Mission Control must merge
  current main and commit the completed repair from the host; merged-state verification remains
  pending. The clean-tree requirement is blocked by this host-owned metadata restriction.
- `PR_BODY.md` now lists this round's actual checks and labels older evidence as historical.
  T234 was expanded; T304/T305 document the behavioral regressions under their original groups.
  F043/F112/F129/F135 and the PRD describe the repaired behavior. All 146 features/305 test entries
  retain `implemented: true` and `commitGroup`; this accounting is not a full-card runtime pass.

Plan accounting:

| Step | State | Files / evidence |
|---|---|---|
| 1 core-rules | already done | Accepted rules/matrix/default-priority/whitelist behavior preserved |
| 2 email-hotfix | already done | Accepted inbound defaults authz/location fixtures/fallback/locales preserved |
| 3 test-harness | already done | Second-board harness unchanged; no expected-fail rows reintroduced |
| 4 category-schema | already done | Existing migration order/journal/down untouched; groups 4–6 stay together |
| 5 category-rules | repaired | `shared/lib/tickets/boardFieldRules.ts` reads identities for deleted copies |
| 6 category-filters | verified | Shared predicate/client aliases preserved; REST and live-membership suites pass |
| 7 impact-urgency | already done | Explicit clears, D5 assessment clearing and derived levels preserved |
| 8 writers-create | already done | Refuse/fallback policy and common create preserved |
| 9 writers-update | already done | Shared patch rules and unrelated legacy edits preserved |
| 10 priority-pickers | already done | Accepted behavioral conversions and T180 NULL-family fix preserved |
| 11 board-lifecycle | repaired | `boardLifecycle.ts`, REST deletion regression; one create unchanged |
| 12 board-type-switch | already done | Accepted form synchronization/help id/theme changes preserved |
| 13 sla | repaired | `slaService.ts`, `slaSubscriber.ts`, real completion recovery regression |
| 14 cleanup | already done | Accepted removals unchanged; emailService remains |
| 15 guard | repaired/verified | Syntax-tree write scanner, callable-root fixtures, repository guard |
| 16 docs | updated | docs/itil/itil-integration.md, PRD, features/tests, SCRATCHPAD, local PR_BODY |
| Latest findings 1–3 | repaired | Retained category identities, durable completion snapshot, callable writes |
| Earlier accepted operator feedback | preserved | Source-test conversions, category edge cases/permissions, badges, main merges, worker/import lifecycle, SLA policy concurrency and timing, type-switch flow retained |
| Current main integration | blocked | Parent-checkout ORIG_HEAD.lock permission error; host handoff |
| Commit/clean tree | blocked | No metadata retries after permission denial; host must commit |
| Browser/production build/slot synchronization | not repeated | Backend-only scoped repair; host merge pending; prior evidence retained |
| Operator actions/CI monitoring/push | skipped | Outside authorized repository-only scoped repair |

No browser, application request, live database mutation, production action, external resource,
stash, background agent or scheduled follow-up was used. The missing-clock observation remains
unisolated; no speculative fix was added. `git diff --check` and JSON plan accounting passed.

Suggested host repair commit (after resolving main integration):

```
Preserve ITIL identities and SLA retries

Retain deleted standard-category identities and recover close-event SLA
completion from its committed audit snapshot. Detect callable ticket
writes in the guard and cover each repair with focused regressions.

Alice keeps the category keys and SLA clock in order. 🗝️ 🕰️
```

## 2026-11-25 scoped review repair — MSP saved category views (mc15)

Read the four plan files and confirmed both current review references against `b0200517f4`:
`TicketingDashboardContainer.tsx:1071` constructed the named-view known universe without aliases;
`ticketListViewAdapter.ts:186` dropped otherwise valid board copies. Separately,
`optimizedTicketActions.ts:2761` grouped only live categories, so default-view validation in
`ticketViewSettings.ts:336` could not recognize deleted-copy identities. The original groups and
previously accepted fixes were already implemented and were not reopened.

Changes within category-filters/F057/F059:

- `getTicketFormOptions` uses the existing `attachRetainedCategoryFilterIds` helper before grouping.
  Both category reads and journal reads remain tenant scoped. It returns live `categoryAliases`
  and separate `retainedCategoryIds`; historical ids belong to the valid filter universe rather
  than the label alias map. This preserves SQL's exact-or-standard match when an original custom
  row still exists, and avoids relabeling that custom row as a standard category.
- The dashboard includes retained ids in the known universe for board/tenant defaults and named
  views, and passes live aliases into the named-view adapter. The adapter translates scalar,
  inclusion and exclusion selections before validating them. Unknown and foreign retained ids
  still drop; no persisted view, ticket, migration or category is rewritten.
- `TicketingDashboardContainer.savedCategories.test.tsx` executes the actual options action,
  grouping, container, `useListViews`, adapter and category predicate. The deletion cases call
  `deleteBoardCore` first with no pre-existing identities for those board copies, then load named,
  personal-default, board-default and tenant-default filters. Board/tenant cases exercise tab
  arrival; initial remembered-board server rendering already validates with an unknown universe
  and keeps these selections. The test checks selected rows, inclusion/exclusion values and
  dropped-reference feedback, including exact custom matches and foreign-tenant isolation.
  Auth identity/permissions, unrelated people projection, list-view transport, list fetch and the
  table presentation are stubbed; category loading, deletion, sanitization and portable SQL are
  real. SQLite substitutes for PostgreSQL DML; only the unrelated empty tag query's DISTINCT ON
  is reduced to DISTINCT. These tests do not claim PostgreSQL/Citus or browser verification.

The initial new-test run exposed fixture assertions, not additional product defects: the list
fetch takes three arguments, and board/tenant defaults apply on tab arrival (the server has
already prepared initial filters). The fixture now drives that tab arrival and checks the actual
three-argument fetch. No case was removed or skipped. T114/T115 now name the application-path
coverage; T306 records the deletion/default regressions. All 146 features and 306 test entries
are implemented with their original commit groups; F057/F059 descriptions and the PRD match this
repair. This accounting does not claim the pending main-integration gate has passed.

Verification from `server/`:

```sh
../node_modules/.bin/vitest run \
  ../packages/tickets/src/components/TicketingDashboardContainer.savedCategories.test.tsx \
  ../packages/tickets/src/lib/__tests__/ticketListViewAdapter.test.ts \
  ../packages/tickets/src/lib/ticketViewSettings.test.ts \
  ../packages/tickets/src/actions/optimizedTicketActions.tenantScopedAuth.contract.test.ts \
  src/test/unit/api/boardService.itilDelete.test.ts \
  src/test/unit/itilLiveCategoryMembership.test.ts --coverage.enabled=false --silent
```

**6 files, 88 tests passed, no skipped cases** (9 + 9 + 46 + 11 + 10 + 3). After making the negative
fixture explicitly create/delete its custom category, the new render suite passed again, 9/9.
`node scripts/guard-ticket-board-field-rules.mjs` and `git diff --check` pass. No shared module,
API schema, locale, migration or dependency changed, so no shared build or generated artifact
update is needed for this repair alone. The local PR_BODY Testing section records this run and
labels earlier production/browser evidence as historical.

Final code review traced the loader output through both known universes and the actual view hook
before query execution. It checked that historical ids are selections only, not label aliases;
that tenant-scoped journal identities are limited to live standard categories; and that server
initial-board loading, unknown universes and non-category filters keep their earlier behavior.
No browser was needed or driven. The earlier missing-clock observation remains unisolated and
has no speculative fix here. SLA stage publication, recovery snapshots and Temporal timing are
untouched.

Main and commit handoff:

- Read-only `git rev-parse origin/main` and `git ls-remote origin refs/heads/main` agree on
  `b2d0021b9e0735ad0ffeea574764047eb5d8442d`. At the start and final check,
  `git rev-list --count HEAD..origin/main` returns 42. Main integration is **not complete**.
- The previous round recorded the exact host-owned failure:
  `fatal: update_ref failed for ref 'ORIG_HEAD': cannot lock ref 'ORIG_HEAD': Unable to create
  .../.git/worktrees/alga-psa-mc15/ORIG_HEAD.lock: Operation not permitted`.
  Per the operator's no-retry instruction, no Git metadata write or permission change was
  attempted this round. Mission Control must commit these completed files and merge current
  main, preserving existing work. Dependent artifact regeneration, migration-order checks and
  merged-state/slot synchronization and verification remain pending at that host boundary.
- No push, external PR edit, production/shared-infrastructure action, external resource, stash,
  background agent, schedule, CI polling or full-suite run occurred.

Plan accounting:

| Step | State | Files / evidence |
|---|---|---|
| 1 core-rules | already done | Accepted rules, matrix, seeding and whitelist work unchanged |
| 2 email-hotfix | already done | Accepted fallback, authz, location regression and locale work unchanged |
| 3 test-harness | already done | Accepted integration harness and completed surface rows unchanged |
| 4 category-schema | already done | Accepted mapping/rollback edge cases unchanged; groups 4–6 remain together |
| 5 category-rules | already done | Accepted ownership, locks, retained edits and badge fixes unchanged |
| 6 category-filters | repaired | optimizedTicketActions, dashboard container, named-view adapter and rendered application-path suite |
| 7 impact-urgency | already done | Accepted clear semantics and derived levels unchanged |
| 8 writers-create | already done | Accepted refusal/fallback writer funnel unchanged |
| 9 writers-update | already done | Accepted patch rules and legacy edit behavior unchanged |
| 10 priority-pickers | already done | Accepted rendered/action tests and T180 NULL-family repair unchanged |
| 11 board-lifecycle | already done / verified | One create and concurrency repair retained; deletion suite passes |
| 12 board-type-switch | already done | Accepted form synchronization, help-button id and theme fixes unchanged |
| 13 sla | already done | Accepted hooks, production evidence, strict publishing, retry and Temporal timing unchanged |
| 14 cleanup | already done | Accepted dead-path cleanup unchanged; emailService remains |
| 15 guard | verified | Repository guard passes with no new exemption |
| 16 docs | updated | PRD, SCRATCHPAD, features/tests lists and local PR_BODY |
| Current review findings 1–2 | repaired | Live aliases and deleted-copy saved/default view selections preserved |
| Current review finding 3 / origin-main integration | blocked | Host-owned metadata failure; 42 main commits still absent |
| Earlier accepted operator review items | preserved | Category edge cases, checklist matching, source-test conversions, priority fix, worker/import create, SLA/concurrency and UI work not reopened |
| Commit / clean tree | host handoff | No retry after recorded metadata denial; completed files await host commit |
| Browser, production build and broad regression | skipped | Scoped instruction; changed paths have focused behavioral tests |
| Post-merge artifact/slot verification | blocked | Requires successful host merge first |

Suggested host commit:

```
Preserve saved standard-category filters

Carry live aliases and retained identities through MSP view loading so
named and default views keep their category constraints after deletion.
Cover the actual loader, dashboard, view hook and SQL matching paths.

Alice keeps the saved category keys through the looking glass. 🗝️ 🪞
```

## 2026-11-28 scoped round — after-merge checks, workflow create echo, single-category delete (mc15)

Current `origin/main` (`3c7ef13a8c`) was merged into the branch from outside the round
(`559a094454`); `git rev-list --count HEAD..origin/main` is 0 at the start of this round. The
merge brought 87 commits. The round did not redo the merge.

### After-merge checks

- The three card migrations still sort last: the newest migration main added is
  `20261124010000_repair_invoice_status_from_recorded_payments.cjs`, and the card's are
  `20261124120000`, `20261124120100`, `20261124120200`. `npm run lint:migrations` →
  *0 violations, 22 annotations honoured, 0 undecided, 0 stale, 3 files scanned*.
- `npm install` (clean), `npm run build:shared` (success), `npx nx build-deps server`: every
  dependency package built; only the terminal `server:build` target failed, with
  `FATAL ERROR: Ineffective mark-compacts near heap limit ... heap out of memory` at the 8 GB
  `NODE_OPTIONS` ceiling. That is the Next production build on this host, not a package build, and
  not something this round changed; the production-build proof for T214 was recorded in the
  2026-11-24 round and is repeated below through the running slot instead.
- `npm run artifacts:check` regenerated the OpenAPI (CE 1261 / EE 1305 routes), the MCP and chat
  registries (CE 894 ⊂ EE 893 entries) and the pseudo-locales (106 files from 53 sources) and
  reported **clean (0 drifted files, OpenAPI additive vs HEAD)**. Nothing in the working tree
  changed, so the textual merge of the generated files was already correct. The drift allow-list
  still holds its 225 entries.
- `npm run guard:ticket-board-field-rules` → OK. `npm run test:i18n` → 81/81. The pinned lists
  (`readAuthorizationCoverage.contract.test.ts`, `permissionCoverage.contract.test.ts`) → 9/9.
- Every ITIL suite: 27 unit suites (213 tests) and 15 integration suites against this slot's
  Postgres — the second-ITIL-board surface suite 44/44 with no expected-fail rows left, and the
  other 14 suites 172/172. The merge broke nothing.
- Slot brought in line: `npm install`, shared and dependency packages rebuilt, CE+EE migrations
  run (`node scripts/run-ee-migrations.js latest`, batch 62, 5 migrations), dev server restarted
  on 3115 and serving. One piece of slot bookkeeping was needed first: this slot's
  `knex_migrations` still held the card's migrations under the timestamps they carried before they
  were restamped (`20261122120000`/`20261123090000`/`20261123093000`), so knex called the
  directory corrupt. The three rows were renamed to the current file names — the files are
  byte-identical renames (`git log --diff-filter=R` reports R100) — rather than re-running them.

### Workflow `tickets.create` reported the asked-for priority (F147, T307)

`shared/workflow/runtime/actions/businessOperations/tickets.ts` created with
`boardFieldPolicy: 'fallback'` and then returned `priority_id: input.priority_id`, so a step
branching on the action's output saw a priority the ticket does not have whenever the board uses
the other family. It already reloaded the row for `created_at`/`status_id`; the return now takes
the priority from it too. The output schema carries no category, subcategory or board, and
`priority_id` cannot come back null because the input requires one and the fall-back keeps the
candidate when the board has no default.

The other handlers in that file: `tickets.update_fields` runs on the default refuse policy and
already returns `updated.priority_id`; `tickets.assign` and the rest do not echo board-owned
fields. The other fall-back writers (`renewalTicket`, telephony `autoTicketFromCall`, the inbound
webhook create, `entityAppliers`, the service-request provider) return only ticket id and number.
One more echo of the same shape was in `shared/workflow/actions/emailWorkflowActions.ts`: the
inbound-email ticket-create activity entry recorded `ticketData.priority_id` (the defaults row's)
while the ticket was created with the resolved `priorityId`. It now records the resolved one.

### A single standard-category delete lost the identity filters match on (F148, T308)

`packages/tickets/src/services/boardLifecycle.ts` journalled an `identity` row for every standard
copy it was about to delete; the two individual deletes did not. Path: two ITIL boards created
after deployment, a saved cross-board selection holding the first board's copy, that board
switched to its own categories, its unused copy deleted — the selection stopped matching the
surviving board's copy, because `attachRetainedCategoryFilterIds` had nothing to offer
`standardCategoryFilterOptions` and the id was dropped as unknown.

The retention is now one shared rule, `retainStandardCategoryIdentities` in
`shared/lib/tickets/boardFieldRules.ts`, next to the read half that consumes the journal. It takes
the ids about to go, skips rows with no standard link, skips an identity already journalled, reads
each row's own `board_id`, and stays inside the tenant on both the category read and the journal
read. Four callers, no second copy of the loop:

- `boardLifecycle` board delete (its inline loop removed; the rows it passes all sit on the board
  being deleted, so reading `board_id` from the row gives the same value it wrote before);
- `packages/tickets/src/actions/ticketCategoryActions.ts`, both delete branches — the forced
  cascade retains the parent and every collected descendant before deleting them, the ordinary
  branch retains the leaf inside the `deleteEntityWithValidation` callback;
- `server/src/lib/api/services/CategoryService.ts` before its `del()`;
- `packages/reference-data/src/actions/referenceDataActions.ts`, the `categories` branch of
  `deleteReferenceDataItem` (2026-11-28 review). This is the delete behind the onboarding wizard's
  "Current Categories" table (`packages/onboarding/src/components/steps/TicketingConfigStep.tsx`
  renders a Remove button per row), and it was the one path that still deleted a standard copy
  without journalling. Its ITIL guard only refuses while the row's board still uses the standard
  set, so the copies a board type switch leaves behind are deletable here exactly as in settings.
  The retention goes inside the same `deleteEntityWithValidation` callback as the delete, so it
  shares the transaction; the `category` deletion config blocks a row that still has children
  (`packages/core/src/config/deletion/index.ts`, the `subcategory` dependency), so this path never
  cascades and passes the single id. `reference-data` may not import `tickets`, but the rule lives
  in `shared/`, which it already imports for `listPrioritiesForBoard`.

A copy whose board still uses the standard set is refused by the existing checks
(`validateCategoryDeletionInternal`, `assertCategoryMutable`, the reference-data guard) before any
of this runs, so the only rows that reach the rule are copies a board type switch left behind —
which is the path the review described. `packages/core`'s `validateBulkDeletion` only validates and
deletes nothing, so it needs no retention; no other product code deletes from `categories`.

### SLA clocks on a new ITIL board: slot state, not a branch defect

With the slot in line, an ITIL board was created through `POST /api/v1/boards` and a ticket on it
through `POST /api/v1/tickets`. The board came out of the one create with its ITIL Standard SLA
policy and an ITIL default priority assigned and its 35 per-board standard categories, with no MSP
page rendered — T214's acceptance, on the merged branch. The ticket's `sla_policy_id`,
`sla_started_at`, `sla_response_due_at` and `sla_resolution_due_at` were all null and stayed null.

The cause is this host's shared Redis, not this branch:

- the slot's SLA subscriber is registered and connected — the dev-server log has
  `[SlaSubscriber] Registered SLA event handlers`, and the slot's server process appears as its
  own consumer in the `event-processors` group;
- that group on `alga-psa:event-stream:global:TICKET_CREATED` holds 711 consumers, because every
  host-run dev server of every worktree joins it and no worktree sets `REDIS_PREFIX` or
  `REDIS_EVENT_CONSUMER_GROUP`;
- immediately after the create, `XPENDING` showed the new ticket's event (it is the stream's last
  entry) delivered to a consumer belonging to **another worktree's** dev server, whose working
  directory is a different checkout. That server looks the ticket up in its own database, cannot
  find it, and `handleTicketCreatedEvent` throws so the bus redelivers;
- the same stream's dead-letter already holds an event from an earlier session that died after 11
  deliveries, for a ticket that exists in exactly one other worktree's database.

So a ticket created on one slot starts its SLA only if that slot's own server happens to win the
delivery. Nothing was changed for it: no product code, no repair job, no slot configuration. The
fix, when a future SLA browser check is wanted on a slot, is to isolate the bus per worktree
(`REDIS_PREFIX`), which is slot setup rather than product work.

### The retention proved on real PostgreSQL, and one more piece of stale slot schema

Deleting the observation board through `DELETE /api/v1/boards/{id}` journalled 35 `identity` rows
for its standard copies and then removed them — the shared rule on a real PostgreSQL with the real
check constraint, not the in-memory fixture. The first attempt failed with
`new row for relation "itil_category_remap" violates check constraint
"itil_category_remap_kind_check"`, because this slot's constraint still listed only
`replace, insert, reparent, unflag`: the slot ran this migration in an earlier round from the copy
that predated the `flag` and `identity` kinds, and the migration's constraint reconciliation runs
only when the migration runs. The released file always installs all six values, and the pre-restamp
copy never existed outside this branch, so no deployed database can reach that state — the same
class of half-built slot schema as the 2026-11-23 leftover board. The slot's constraint was brought
in line with the committed migration (drop and re-add with the six values) rather than any product
change, and the delete then succeeded. Everything the observation created on the slot — the board,
its ticket, its journal rows and the API key — was removed afterwards.

### Verification for this round

```sh
npm run lint:migrations
npm run artifacts:check
npm run guard:ticket-board-field-rules
npm run test:i18n
cd server && npx vitest run src/test/unit/product/readAuthorizationCoverage.contract.test.ts \
  src/test/unit/product/permissionCoverage.contract.test.ts
cd server && npx vitest run $(ls src/test/unit | grep -i '^itil' | sed 's|^|src/test/unit/|') \
  src/test/unit/api/boardService.itilDelete.test.ts \
  src/test/unit/api/ticketService.standardCategories.test.ts \
  src/test/unit/itilCategoryDeleteIdentity.test.ts \
  src/test/unit/workflowTicketAssignmentModelRuntime.test.ts
cd server && TEST_DB_NAME=test_db_mc15 DB_HOST=127.0.0.1 DB_PORT=5432 \
  npx vitest run --config vitest.config.ts src/test/integration/itil*.ts
```

Results: migration lint clean; artifacts clean; guard OK; i18n 81/81; pinned lists 9/9; ITIL unit
27 files / 213 tests; the new `itilCategoryDeleteIdentity` 5/5 and
`workflowTicketAssignmentModelRuntime` 6/6 (the fifth and sixth being this round's cases); ITIL
integration 15 files / 216 tests. The suite database and the schema template this run created on
the shared Postgres were dropped again, together with the slot API key and the board and ticket
the SLA observation made.

## Two stale test expectations this card left behind (mc15)

Started clean at `5d5af9eee9`. Both reported failures are expectations the card never updated when
the code under them moved; neither is a product defect, so nothing in `shared/`, `packages/` or
`server/src/lib` changed this round.

- **`server/src/test/unit/api/boardService.writable.test.ts`, "hands an update and a delete to the
  board lifecycle".** The assertion was written in `f535e3c108` against the delete options of the
  time; `confirmLastItilBoard: true` reached `BoardService.delete` later, in `fe1cc44adb`. The
  intended behaviour is the one already recorded above under F112: a REST caller cannot answer the
  last-ITIL-board prompt, so REST confirms it itself and still leaves the tenant's ITIL priorities
  alone (`cleanupItil: false`). The expectation now names all three options. The blocking checks
  are unchanged and `boardService.itilDelete.test.ts` still covers them.

- **`server/src/test/integration/recurringTicketTemplates.integration.test.ts` case #9.** This case
  belongs to the recurring-templates card, not to this one, and asserted that a template's Impact
  and Urgency always reach the generated ticket. That held only because the generator stored
  `template.itil_impact`/`itil_urgency` unconditionally. `instantiateTicketTemplate` now resolves
  them through `resolveTicketPriorityFieldsOrThrow`, so R4 applies: #9's template sat on a board
  with the tenant's own priorities, where the pair is dropped. The case was reconciled with R4
  rather than the rule bent back: it now makes its board ITIL (both kinds, standard categories
  seeded the way T081 does it) with the fixture's priority carrying `itil_priority_level` 3, which
  is what Impact 2 × Urgency 3 computes, and asserts the stored pair and that matrix priority; it
  then generates a second occurrence from the same assessment on the non-ITIL board with a plain
  priority and asserts the pair is empty and the template's priority stands. Custom fields and the
  `TICKET_CREATED_FROM_TEMPLATE` activity are asserted as before. R4 in the PRD records this.

No feature or test in `features.json`/`tests.json` changed state: 148 features and 308 tests remain
implemented, each with its `commitGroup`.

### Verification for this round

```sh
cd server && npx vitest run src/test/unit/api/boardService.writable.test.ts \
  src/test/unit/api/boardService.itilDelete.test.ts
cd server && TEST_DB_NAME=test_db_mc15 TEST_DB_PORT=5432 DB_PORT=5432 DB_HOST=127.0.0.1 \
  npx vitest run src/test/integration/recurringTicketTemplates.integration.test.ts
```

Results: `boardService.writable` 6/6 and `boardService.itilDelete` 10/10;
`recurringTicketTemplates.integration` 16/16, both #9 and T081 among them. `TEST_DB_PORT` alone is
not enough on this slot — the integration setup reads `DB_PORT`, so both are set. The database this
run created on the shared Postgres (`test_db_mc15`) was dropped again.

## Three CI-lane repairs this card's own commits caused (mc15)

Started clean at `3a343daca4`. All three were reported by the tester as reproducible and caused by
this diff; none is a behaviour change, so no feature or test changed state.

- **`packages/tickets/src/actions/ticketImportActions.ts` typechecked `never`** (TS2339 ×3, in the
  `server` lane too). `actionError()` returns `ActionMessageError`, which is deliberately `never`
  (`packages/ui/src/lib/errorHandling.ts`), so `(await localizeActionError(actionError(…)))
  .actionError` cannot be read as a property. The file already knew this: its older
  `ticketImportRowErrorMessage` casts through `as unknown as { actionError?: unknown }`. That cast
  is now the one helper `localizedActionErrorText(payload, fallback)`, which the older helper and
  the three per-row board-field sites all call — the two F071 per-row refusals and the nested per-problem reasons among them. The
  English string each site already built is passed as the fallback, so the message is
  identical whether or not the locale has the key; `ticketImport.boardFields.test.ts` still sees
  the Spanish row message with the reasons nested inside it.

- **`packages/event-bus/src/ticketSlaStageEvents.transport.test.ts` typechecked `any`** (TS7031).
  The Redis double is `EventEmitter & Record<string, any>`, so `client.xAdd.mock.calls` is `any`
  and the destructured `([stream])` in the `filter` had no contextual type. The call list is now
  named once as `[string, string, Record<string, string>][]` (xAdd's stream/id/message), which also
  types the `message` the loop below reads.

- **`packages/tickets` could not collect `boardActions.mutationGuard.test.ts`.** T205 imports
  `@alga-psa/auth/localizeActionError`; that package's config only had the catch-all
  `@alga-psa/auth/(.*)` → `../auth/src/$1`, and this module is published from `src/lib/`. Added the
  exact alias ahead of the catch-all, the way `packages/documents/vitest.config.ts` already does
  it. The 28 cases ran under the server runner all along, which is why the implementation round did
  not see it. Deliberately *not* fixed by generating aliases from auth's whole `exports` map: that
  would also move `@alga-psa/auth/rbac` and `/boardPolicy` off their `src/<name>.ts` re-export
  shims onto `src/lib/*` for all 353 files of the suite, which is resolution churn this card has no
  reason to cause.

### Verification for this round

```sh
cd packages/tickets && npx tsc --noEmit -p tsconfig.json
cd packages/event-bus && npx tsc --noEmit -p tsconfig.json
cd server && NODE_OPTIONS=--max-old-space-size=14336 npx tsc --noEmit -p tsconfig.json
cd packages/tickets && npx vitest run src/actions/board-actions/boardActions.mutationGuard.test.ts \
  src/actions/ticketImport.boardFields.test.ts
cd packages/event-bus && npx vitest run src/ticketSlaStageEvents.transport.test.ts
npm run guard:ticket-board-field-rules
```

Results: all three typechecks clean (the `server` one needs CI's 14 GB budget; 8 GB OOMs);
`mutationGuard` 28/28 and `ticketImport.boardFields` 12/12 under the *tickets* runner;
`ticketSlaStageEvents.transport` 3/3; guard OK. The 31 tickets test files that import an
`@alga-psa/auth/*` subpath were run together as the alias check: 343/343. No database was created
this round.

## 2026-11-29 scoped round — second merge of main, AMP audit, SLA clocks on an isolated bus (mc15)

### 1. Merge of current `origin/main` (`1456891b81`, 26 commits past the last merge)

Merged, not rebased (`78b0b74e48`). Both conflicts were modify/delete, and both took main's
deletion:

- `packages/co-managed/src/portableWorkCatalog.ts` and
  `server/src/test/unit/product/coManagedPortableSchemaContract.test.ts`. Main deleted the whole
  co-managed portable export/restore surface in `0ebdd48627` and replaced it with AMP, so the
  card's two edits there (carry `standard_category_id`; drop the two `display_itil_*` columns) had
  nothing left to apply to. **F143 and T250 are removed from the feature and test lists**, and the
  PRD's "Checks that came from main and had to change" records why.

**Audit of main's replacement surface against this card.** Everything the operator named was read:

- `packages/migration-spec/src/workspace.ts` (the AMP package dictionary) and
  `server/src/lib/migrations/workspaceMapping.ts` (dictionary → native columns) carry **no ITIL
  column at all**: no `display_itil_*`, no `is_from_itil_standard`, no `itil_priority_level`, no
  `itil_impact`/`itil_urgency`. `work_boards` projects only name and description, so a restored
  board takes the column defaults — `category_type`/`priority_type` both `'custom'`
  (`20250930000001_rename_channels_to_boards.cjs:37-38`) — and its restored categories and
  priorities are plain custom rows. A restore can therefore not produce an ITIL board, a flagged
  category or a mixed board, and the board field rules hold by construction. `T232` now pins both
  files in the place of the deleted portable catalogue.
- `server/src/lib/migrations/appliers/entityAppliers.ts`: AMP's ticket apply still goes through
  `TicketModel.createTicket` with `{ boardFieldPolicy: 'fallback' }` (R6/R7), which the merge kept
  and which `itilCreateWritersContract` and the guard already pin.
- `server/src/lib/migrations/appliers/workspaceAppliers.ts` inserts the restored rows itself. That
  is a row restore of an exported workspace, not a board create: it must keep the package's own
  ids, statuses and categories, so routing it through the one create would corrupt a restore. With
  no ITIL field in the package it cannot break a card rule.
- `packages/db/src/lib/tenantTableManifest.ts`, the deletion-order literal in
  `ee/temporal-workflows/src/activities/tenant-deletion-activities.ts`, and
  `packages/db/src/lib/tenantTableMetadata.ts` (already carried it): the card's new table
  `itil_category_remap` is registered in all three, deleted just before the categories it
  remembers. It declares no foreign key, so `tenantTableForeignKeys.ts` needs no entry;
  `generate-tenant-manifest.ts --place` reports no ordering constraint, and
  `computeTenantDeletionOrder()` reports no violation. The golden counts move 637 → 638 (shared)
  and 638 → 639 (the enterprise manifest).

One consequence had to be settled: `isTenantTable` in the coverage analyzer is manifest
membership, so registering the journal made `getTicketCategories`'s read of it (through
`attachRetainedCategoryFilterIds`) count as touching tenant data. The action never had a
permission check — its own `categories` read goes through the tenant-scoped table helper, a call
form the analyzer does not attribute — so it is pinned with that reason beside its sibling
`getTicketCategoriesByBoard`, which this card pinned for the same reason.

**Migration order.** Main added `20261128120000_amp_workspace_import.cjs` and
`20261128120100_validate_amp_workspace_constraints.cjs`, so the card's three `20261124…`
migrations no longer sort last. Neither of main's two names `categories`, `priorities`, `boards`,
`sla_policies`, `tickets` or anything ITIL, and `npm run lint:migrations` is clean on the merged
tree (*0 violations, 22 annotations honoured, 0 undecided, 0 stale, 3 files scanned*), so **the
card's migrations are not renamed**: nothing in them depends on main's two and no table is shared.

### 2. SLA clocks on a bus of this slot's own

`REDIS_PREFIX=alga-psa-mc15:` was appended to this worktree's `server/.env` (git-ignored) with a
comment saying what it is for. **To undo it:** delete that line and the three comment lines above
it from `server/.env` and restart the slot's dev server; nothing else holds the value, no other
worktree's files or processes were touched, and the shared Redis and Postgres containers were not
changed. The slot's only event-bus process is the dev server on port 3115 (no worker runs for this
slot); after the restart its log shows the consumer groups on the prefixed streams, e.g.
`[EventBus] Created consumer group for stream: alga-psa-mc15:event-stream:global:TICKET_CREATED`.

Then the proof, on a new ITIL board created through the `createBoard` server action (board came out
`itil/itil` with the tenant's `ITIL Standard` policy, `is_itil_standard=true`):

| ticket created by | policy | start | response due | resolution due |
| --- | --- | --- | --- | --- |
| `addTicket` server action (the web path, posted as a form) | set | set | set | set |
| `POST /api/v1/tickets` (201) | set | set | set | set |

The slot's own log handled both events — two `[SlaSubscriber] Handling TICKET_CREATED` followed by
two `[SlaSubscriber] Started SLA tracking for ticket`, and no `Ticket not found for
TICKET_CREATED` line. So the REST ticket's missing clocks in the earlier browser check were the
shared bus, not this branch. Afterwards the two tickets, the board and the temporary API key the
REST half needed were deleted again, and the proof script (which resolves dev server-action ids
out of the running slot's turbopack chunks, so it only works on a dev build) was not kept.

### Verification for this round

```sh
npm run lint:migrations
npm install && npm run build:shared && npx nx build-deps server
npm run artifacts:check
npm run guard:ticket-board-field-rules && npm run test:i18n
cd server && npx vitest run --config vitest.config.ts \
  src/test/unit/product/permissionCoverage.contract.test.ts \
  src/test/unit/product/readAuthorizationCoverage.contract.test.ts \
  src/test/unit/temporal/tenantDeletionManifestCoverage.test.ts \
  src/test/unit/contract/tenantLifecycleLists.contract.test.ts \
  src/test/unit/itilCleanupContract.test.ts
cd packages/db && npx vitest run src/lib/tenantTableManifest.*.test.ts
cd ee/temporal-workflows && npx vitest run --config vitest.no-docker.config.ts \
  src/db/__tests__/tenantTableManifest.test.ts
cd server && npx vitest run --config vitest.config.ts $(ls src/test/unit | grep -i '^itil' | sed 's|^|src/test/unit/|') \
  src/test/unit/api/boardService.itilDelete.test.ts src/test/unit/api/ticketItilLevel.responses.test.ts \
  src/test/unit/sla/slaSubscriber*.test.ts
cd server && TEST_DB_NAME=test_db_mc15 DB_HOST=127.0.0.1 DB_PORT=5432 \
  npx vitest run --config vitest.config.ts src/test/integration/itil*.ts
cd packages/co-managed && npx tsc --noEmit
cd packages/db && npx tsc --noEmit
cd packages/tickets && npx tsc --noEmit
cd ee/temporal-workflows && npx tsc --noEmit
cd server && NODE_OPTIONS=--max-old-space-size=14336 npx tsc --noEmit -p tsconfig.json
```

Results: migration lint clean; `artifacts:check` **clean (0 drifted files, OpenAPI additive)** —
the OpenAPI, MCP and chat registries and the 106 pseudo-locale files were regenerated rather than
hand-merged, and the drift allow-list needed no new entry; guard OK; i18n 81/81; the pinned
permission and read-coverage lists 9/9; the manifest suites 29/29 (shared) and 10/10 (enterprise);
ITIL unit **30 files / 256 tests**; ITIL integration **15 files / 216 tests**, the
second-ITIL-board surface suite 44/44 with no expected-fail rows; five typechecks clean (`server`
at CI's 14 GB budget, as before). `npx nx build-deps server` built every dependency package; only
the terminal Next production build OOMs at the 8 GB ceiling on this host, as in the previous
round. The slot was brought in line with the merged branch: `npm install`, packages rebuilt, CE+EE
migrations run on this slot's database (batch 63, main's two AMP migrations), dev server restarted
on 3115.

The suite database `test_db_mc15` this run created on the shared Postgres was dropped again, with
the three ITIL migration/edit test databases earlier rounds had left behind.

The White Rabbit finally hears his own watch tick, now that the other rabbits run on their own
streams. 🐇⏱️

## Round of 2026-11-29: the test fixtures had to respect the Nx layering

The `circular-deps` workflow went red on the branch and green on main: 9 cycles against the
3-cycle baseline, 6 of them new. A second gate was red for the same reason, `test:nx`
(`tools/nx-tests/nxWorkspace.test.ts`, run on PRs through `production-regression.yml` →
`workspace-tests.yml` → the `nx-tooling` lane): "plans dependency builds without prematurely
building the server" failed, because `nx build-deps server` now scheduled a build of the
separately deployed EE worker.

Nx derives project edges from every import statement, test files included, so four test-only
imports of this card created library→application and application→application edges. `server`
depends on nearly every library, so each library→`server` edge closed a cycle:

| Import | Edge | New home |
| --- | --- | --- |
| `server/test-utils/itilSqliteKnex.ts` from `shared`, `documents`, `inventory`, `tickets`, `co-managed` tests | 5 × lib→`server` | `shared/test-utils/itilSqliteKnex.ts`. It only needs Knex, and `shared` sits below every consumer, so the edges now point down. |
| `server/public/locales/es/msp/settings.json` imported as a module from two `tickets` tests | `tickets`→`server` (static + dynamic) | Read with `readFileSync`, the convention already used by `packages/ui` and `packages/clients` locale tests. A file read is not a dependency. |
| `shared/services/tickets/ticketSlaStageEvents` from a `packages/event-bus` test | `event-bus`→`shared` | The test moved to `shared/services/tickets/ticketSlaStageEvents.transport.test.ts`, beside the publisher it covers; `shared`→`event-bus` is the real direction. |
| `ee/temporal-workflows/.../sla-ticket-workflow` from a `server` test | `server`→`temporal-workflows` | The test moved to `ee/server/src/__tests__/unit/sla/slaSubscriber.pauseRecovery.test.ts`. The recovery it covers only exists in the enterprise edition (EE Temporal backend, EE worker), and `ee/server` may depend on both the CE app and the worker. |

The baseline in `.github/known-cycles.json` was deliberately left at its three entries. Baselining
`server -> temporal-workflows` would not have helped: main's build-plan gate forbids that edge
whether or not it is a known cycle, because it puts the EE worker into the community image build.

Homes were chosen so that no suite loses a CI lane: `shared/**` and `packages/**` tests are in the
server unit shards' include (`server/vitest.config.ts`), and `ee/server/src/__tests__/unit/**` is
the `enterprise-unit` lane's own set (`scripts/lib/test-discovery.mjs`), which
`production-regression.yml` runs on every pull request. `temporal-workflows` was ruled out as a
home for the recovery test: `unit-tests.yml` excludes that project, so the test would have stopped
running on PRs.

Verification of the repair:

```
npx nx graph --file=/tmp/graph.json
node scripts/check-circular-deps.mjs /tmp/graph.json --baseline .github/known-cycles.json
node scripts/guard-keyboard-shortcuts-boundary.mjs --graph /tmp/graph.json
npx vitest run --config tools/nx-tests/vitest.config.ts tools/nx-tests/nxWorkspace.test.ts
npm run guard:ticket-board-field-rules
cd server && SKIP_DB_TESTS=1 npx vitest run migrations/__tests__/itilCategoryCompatibility.test.ts \
  $(ls src/test/unit | grep -i '^itil' | sed 's|^|src/test/unit/|') \
  src/test/unit/api/{boardService.itilDelete,ticketItilLevel.responses,ticketService.standardCategories,kbArticleService.standardCategories}.test.ts \
  src/test/unit/sla/slaSubscriber.completionRecovery.test.ts \
  src/test/unit/onboarding/{onboardingCategoryRules,onboardingTicketPriorityOrder}.test.ts \
  ../shared/services/tickets/ticketSlaStageEvents.transport.test.ts \
  ../packages/tickets/src/components/settings/BoardsSettings.boardTypeSwitch.test.tsx \
  ../packages/tickets/src/actions/board-actions/boardActions.mutationGuard.test.ts \
  ../packages/tickets/src/components/TicketingDashboardContainer.savedCategories.test.tsx
cd shared && npx vitest run models/__tests__/ticketModel.categoryNormalization.test.ts \
  services/tickets/ticketSlaStageEvents.transport.test.ts
cd ee/server && npx vitest run --config vitest.unit.config.ts src/__tests__/unit/sla/slaSubscriber.pauseRecovery.test.ts
cd packages/documents && npx vitest run tests/kbArticleStandardCategories.test.ts
cd packages/inventory && npx vitest run src/lib/ghostUsage.standardCategories.test.ts
cd packages/co-managed && npx vitest run src/ticketEditing.categoryTranslation.test.ts
cd shared && npx tsc --noEmit
cd packages/tickets && npx tsc --noEmit
```

Results: 3 cycles found, 3 known, **no new circular dependencies** (exit 0); the boundary guard OK;
`nxWorkspace.test.ts` **9/9** (the build-plan case that was red is green); the card's guard OK; the
moved and touched suites **all green and at their previous counts** — the recovery test 10/10 in
`ee/server`, the transport test 3/3 under both the `shared` and the server lane configs, the three
`tickets` suites 44/44, the 18 server ITIL suites (unit, api, onboarding and the migration
compatibility suite) 140/140, `shared` 5/5, and the three package
suites 3/3 each. No feature or test entry changed meaning; no production code was touched.

The Cheshire Cat kept its grin and moved to a lower branch, so the tree stopped eating its own
tail. 🐈🌳

## Round of 2026-11-29: a REST board refusal came back as a 500

The review's one finding, and the only product change in this round.

`BoardService.update` delegates to `updateBoardCore` (F104), and that function reported three
refusals as plain `Error`s:

- `packages/tickets/src/services/boardLifecycle.ts:331` — `new Error('Board not found')`;
- `:338` / `:341` — the two co-managed deactivation refusals
  (`CO_MANAGED_ESCALATION_QUEUE_MESSAGE`, `CO_MANAGED_SHARED_BOARD_MESSAGE`).

`rethrowBoardLifecycleRefusal` converted only `BoardLifecycleError`, so all three were rethrown
bare. A plain `Error` has no `statusCode`, `getApplicationErrorStatus` returns undefined, and
`handleApiError` falls through to its default branch: `PUT /api/v1/boards/{id}` for a board the
tenant does not have answered **500 `{"code":"INTERNAL_ERROR","message":"An unexpected error
occurred"}`**, where the route's own contract (`server/src/lib/api/openapi/routes/boards.ts:191`)
promises 404, and the old `BoardService.update` produced one by throwing the
`'Resource not found or permission denied'` sentinel `ApiBaseController.update()` maps. The
co-managed refusals hid their reason the same way, while the settings screen showed it — web and
REST disagreeing on one refusal, which is the drift F103/F104 exist to remove.

The repair keeps one shape for a refusal rather than a second message-matching table in the REST
layer:

- `shared/lib/tickets/boardCreateCore.ts` — `BoardLifecycleError` gains `refusal: 'invalid' |
  'not_found'` (default `'invalid'`), plus `BOARD_NOT_FOUND_MESSAGE` and `boardNotFoundError()`.
- `packages/tickets/src/services/boardLifecycle.ts` — the update throws `boardNotFoundError()` and
  `BoardLifecycleError` for the co-managed refusals; the two `BoardLifecycleError('Board not
  found')` throws in the switch summary and the switch core use the same factory, and
  `deleteBoardCore`'s `NOT_FOUND` result reuses the constant. The invariant throw inside the
  second-connection delete (`:801`) stays a fault: it means the row vanished mid-delete.
- `server/src/lib/api/services/BoardService.ts` — `not_found` → `NotFoundError` (404), every other
  refusal → `ValidationError` (400), including the writable projection's `Invalid board input`,
  which was a 500 for the same reason. A non-refusal still propagates untouched, so a fault is
  still a 500.

No message text changed, so every web `actionError` reads exactly as before: on the web the
`isBoardLifecycleError` branch of `boardActions` returns `actionError(error.message)` just as
`boardActionErrorFrom` did for the same strings. No new locale key was needed, and no status
outside the documented 400/404 pair was introduced.

Checks:

```
cd server && npx vitest run --config vitest.config.ts \
  src/test/unit/api/boardService.writable.test.ts src/test/unit/api/boardService.itilDelete.test.ts \
  src/test/unit/itilReviewBoardLifecycle.test.ts src/test/unit/itilBoardLifecycleContract.test.ts \
  src/test/unit/itilBoardTypeSwitchContract.test.ts src/test/unit/itilBoardFieldRulesGuard.test.ts \
  src/test/unit/itilCleanupContract.test.ts
cd packages/tickets && npx vitest run src/actions/board-actions/
npm run guard:ticket-board-field-rules
cd shared && npx tsc --noEmit ; cd packages/tickets && npx tsc --noEmit ; cd server && npx tsc --noEmit
```

Results: the board suites green — `boardService.writable` 9/9 (three new cases: the two refusal
kinds through create and update, and a fault that stays a fault), `itilReviewBoardLifecycle` 6/6
(the new case drives the real `updateBoardCore` and `summariseBoardTypeSwitch` against an unknown
id and another tenant's board), the five board-action suites 49/49 (the new case drives the real
update core with a live co-managed count), the other ITIL contract suites unchanged. The guard OK;
`shared`, `packages/tickets` and `server` typechecks clean. One existing pin had to move with the
code: `itilBoardLifecycleContract` held the re-export line verbatim, and now matches the three
names inside the braces, so the pin survives a fourth name there. `boardNotFoundError` is not
re-exported by the tickets package: the one place that needs the kind is the REST service, which
reads it off the error, and an export with no consumer is what this plan keeps removing.

Proved on the running slot as well, against the two statuses the finding named (a short-lived API
key, removed afterwards; no row of the slot's data was changed by either call):

```
PUT /api/v1/boards/<unknown uuid>            -> 404 {"code":"NOT_FOUND","message":"Board not found"}
PUT /api/v1/boards/<a custom board>          -> 400 {"code":"VALIDATION_ERROR","message":"A board uses
  {"category_type":"itil"}                           the standard ITIL categories and priorities
                                                     together, ..."}
```

The custom board still read `category_type: custom, priority_type: custom` afterwards, so the
refusal still happens before the write.

The White Rabbit stopped shouting "off with its head" at every caller who asked for a board that
was never there — a plain "no such board" does nicely. 🐇🚪


## Round of 2026-11-30: the deferred column drop (mc15)

The operator's note of 2026-11-30, item 1. The drop of `boards.display_itil_impact` and
`display_itil_urgency` cannot ship in this PR. Migrations run before traffic moves to the new
version: the version in production still selects both columns in
`packages/tickets/src/actions/ticketCategoryActions.ts` and inserts them on board create in
`packages/tickets/src/actions/board-actions/boardActions.ts` (on `origin/main`), with readers in
QuickAddTicket, TicketInfo, BentoHero and `useTicketFieldReferenceData`. Between the migration and
the cutover — and after any rollback — both of those fail for every tenant.

What changed:

- `server/migrations/20261124120200_drop_board_itil_display_columns.cjs` is removed. The branch now
  carries two migrations, `20261124120000_itil_categories_per_board.cjs` and
  `20261124120100_flag_itil_standard_sla_policy.cjs`.
- Both columns are `boolean DEFAULT false` (added by
  `20250916120000_add_itil_configuration_to_channels.cjs`, carried over by the channels→boards
  rename), so this branch's create, which names neither column, inserts cleanly while they are
  still there. `itilBoardLifecycle` T232 proves it on a live database.
- The code half stands: nothing reads or writes them, both keys are still accepted and stripped by
  `boardInputSchema`/the REST board schema, and the REST response does not describe them.
  `itilCleanupContract` T232 now asserts the code half plus "no migration on this branch touches
  the columns" instead of pinning the deleted migration's body; the lifecycle integration case
  asserts the payload's `true` reached nothing instead of the column being absent.
- `scripts/ci/artifact-drift-allow.json`: the four reasons now say the columns are no longer read
  or written and that the drop ships later, rather than that they are dropped.
- Plan files: F134 and T232 say the drop moves to a follow-up release; the PRD's "Data Model and
  API" line and its deviations section say the same.

Slot state, not product code: this slot's database had already run the drop. Re-added as main has
them and the migration row removed, so the slot matches the merged branch —

```
ALTER TABLE boards ADD COLUMN IF NOT EXISTS display_itil_impact boolean DEFAULT false,
                   ADD COLUMN IF NOT EXISTS display_itil_urgency boolean DEFAULT false;
DELETE FROM knex_migrations WHERE name = '20261124120200_drop_board_itil_display_columns.cjs';
```

The Queen's gardeners painted the two white roses red again, since the croquet game is still being
played on the old lawn for a while yet. 🌹🃏

## Round of 2026-11-30: a category on its own kept a subcategory nobody chose (mc15)

Item 2 of the note. `prepareTicketFieldPatch` took the stored `subcategory_id` whenever the patch
did not name one, handed the pair to `findBoardFieldProblems` and refused the write with
"Subcategory … does not belong to the selected category". So changing only a ticket's category was
impossible on any ticket that had a subcategory — on every surface, because they all share the
rule.

The fix is in the rule: a subcategory the patch did not name is not the caller's choice, so a
category change clears it when it no longer fits, under both policies. A patch that names both
halves and they do not fit is refused exactly as before. This is the principle the board move
already followed for a category the patch did not name (F089).

Proved three ways, each driving a real surface:

- `itilUpdateWriters` T310 at the rule level (move, clear, a subcategory that still fits survives,
  and the named mismatched pair still refused) and through `TicketModel.updateTicket`, which is the
  workflow `tickets.update_fields` and inbound-webhook update path — 21/21.
- `itilRestTicketUpdate.integration.test.ts`, a new suite that drives the real
  `TicketService.update` (`PUT /api/v1/tickets/{id}`) — 1/1. Reverting only
  `shared/lib/tickets/boardFieldRules.ts` makes it fail with the ValidationError from
  `TicketService.ts:2324`, so the case holds the defect down.

The drawer path of item 3 is covered with that item.

```
cd server && TEST_DB_NAME=test_db_mc15 DB_PORT=5432 DB_HOST=localhost npx vitest run \
  --config vitest.config.ts src/test/integration/itilUpdateWriters.integration.test.ts \
  src/test/integration/itilRestTicketUpdate.integration.test.ts
```

The Cheshire Cat changed which tree it sat in and no longer insisted on keeping the old branch under
its paws. 🐈🌳

## Round of 2026-11-30: the drawers could not set an assessment (mc15)

Item 3 of the note. `TicketDetails.handleBatchSaveChanges` has a fall-back for hosts that pass no
`onBatchTicketUpdate`, and that fall-back wrote one field per call. `TicketInfo` collects Impact and
Urgency into one `changes` object, so the pair arrived together and left as two writes: the first
half alone is refused by the rule on a ticket with no assessment (correct for an interactive write,
R4), and the pair was lost. Only `TicketDetailsContainer` passes `onBatchTicketUpdate`, so every
drawer host was affected: the client and contact ticket drawers, the scheduling, activity, asset and
project cross-feature drawers and `useTicketDetailsDrawer`.

Fixed in the sender, once, inside the screen rather than in each host: `handleItilFieldsChange`
takes the fields it is given and writes them in a single `updateTicketWithCache` call;
`handleItilFieldChange` is a one-field wrapper for the interactive pickers, whose single half the
rule still refuses. The batch fall-back now writes the ticket fields first (so a board or category
the same batch carries is in place) and the assessment last, as one statement. The suppression
branch does the same.

Two senders were looked for, not one: `TicketInfo` also has a per-field branch for a host that
passes no `onSaveChanges`, but both product renders of `TicketInfo` (`TicketDetails` lines ~4790 and
~5034) pass it, so that branch is reached only by its own tests. Left alone.

New strings `messages.itilAssessmentUpdated` / `itilAssessmentUpdateFailed` in all 11 locales
(es usted-only, xx/yy pseudo). `find-missing-i18n-keys`, `audit-all` (8 locales, 0 forbidden) and
template parity for all 8 pass.

T311 renders the screen the way a drawer host does and asserts exactly one write carrying both
halves, then the settled priority on screen. Reverting only `TicketDetails.tsx` fails it with
"expected [ …(2) ] to have a length of 1". `packages/tickets` `src/components/ticket/__tests__`
36 files / 235 tests pass.

The Mad Hatter poured the tea and the milk into the cup in one go, since pouring the tea alone had
been getting the cup taken away. 🫖🎩

## Round of 2026-11-30: the webhook update refused where the create fell back (mc15)

Item 4 of the note. `packages/tickets/src/actions/inboundActions.ts` ran the create with
`boardFieldPolicy: 'fallback'` and the update with the default, so a webhook update carrying a
priority of the other family or a category of another board lost the whole update — the title and
the status it carried with it — and nobody was there to read the field error (R6/D7). Both webhook
update actions now ask for the fall-back: `updateTicketByExternalId` and
`changeTicketStatusByExternalId`, the second of which moves boards and could be refused on the
destination's priority family.

The workflow half of the item: a refused board-owned field reached a workflow author as
`INTERNAL_ERROR`, because `rethrowAsStandardError` matched no pattern in the rule's message.
`shared/workflow/runtime/actions/businessOperations/shared.ts` now recognises the refusal by its
code (one module instance is not guaranteed, so not `instanceof`) and reports
`ValidationError` / `VALIDATION_ERROR` with `details.field`, the way a server action reports it
through `ticketActionErrorFrom`. Every business-operation action gets that for free, so
`tickets.update_fields` — which keeps the refusing policy, as the author can read the error — names
the field it refused.

Checks: `itilUpdateWriters` 24/24 (three new webhook cases: a wrong-family priority repaired to one
that fits, a foreign category dropped, a board move that keeps the status), the surfaces suite 44/44
with its "Inbound webhook update" probe rewritten to the fall-back (and the interactive refusal
kept beside it), `ticketInboundActions` 6/6 with both call sites pinned to the policy, and the new
`shared.boardFieldRefusal` 2/2.

The Scarecrow stopped being sent home for having one straw out of place — they just tuck the straw
back in and let him walk on. 🌾🧠

## Round of 2026-11-30: a board editor that refused every save (mc15)

Item 5 of the note. `BoardsSettings` re-sends every field it holds on each save of an existing
board, including `default_priority_id`, and `updateBoardCore` checked any supplied default against
the board's kind, changed or not. A board whose stored default is of the other family — boards like
that exist — could therefore not be renamed, re-ordered or re-described at all. The effect at
~790 that clears a mismatched default skips existing boards, so nothing cleared it either.

Server (`packages/tickets/src/services/boardLifecycle.ts`): the default priority is checked when the
write changes it, or when the write changes the board's priority kind. An unchanged stored value
does not block a save of another field — the rule tickets already follow (R5/D3). Changing it to
another value of the wrong family is refused exactly as before.

Editor (`packages/tickets/src/components/settings/BoardsSettings.tsx`):

- a warning line under the default-priority picker (`board-default-priority-mismatch-warning`,
  `ticketing.boards.fields.defaultPriority.mismatch`, 11 locales, nl using the glossary's "bord")
  when the board's stored default is of the other family or no longer exists, the way a stored
  inbound default that does not fit its board is badged. Without it the picker just looks empty,
  because it lists only the board's family.
- an ordinary save of an existing board no longer sends `category_type` or `priority_type` at all.
  The type switch is the only path that changes them, so an editor opened before another admin
  switched the board cannot switch it back by saving a rename. Creation still derives both from the
  ITIL toggle, which is the only place that toggle renders.

Checks: `itilBoardLifecycle` 14/14 with the new T314 (reverting only `boardLifecycle.ts` fails it
with the board rule's own message), `BoardsSettings.boardTypeSwitch` 8/8 with the new T315
(reverting only `BoardsSettings.tsx` fails it), `boardService.writable` 10/10 with the REST
projection case, `itilBoardLifecycleContract` and `itilBoardTypeSwitchContract` unchanged, i18n
audit and parity green.

The Tin Man was finally allowed through the gate without being sent back for the dent he came with.
🪓🚪

## Round of 2026-11-30: behaviour while Redis is down (mc15)

Item 6 of the note, two places.

**`packages/event-bus/src/eventBus.ts` — a cool-down beside the recovery.** Clearing the failed
attempt (this branch's earlier fix) removed the poisoned promise but left every caller during an
outage starting its own connect cycle and waiting it out: a request that publishes hangs, and at
boot each subscriber registration retries separately. A failed attempt is now remembered for
`CONNECT_COOLDOWN_MS` (2 s); inside the window a caller gets the last error at once, the first
caller after it tries again, and a success forgets the failure.

The registration half: `subscribe()` put the handler in the map *after* `initialize()`, so an
outage decided which handlers the process had — and a Redis that came back mid-boot left some
subscribers registered and some not. The handler now goes into this process's own map first, and
when the Redis-side work fails the subscription stays and the consumer loop is started: that loop
re-ensures the stream and group of every active subscription on each cycle
(`startEventProcessing`, the `ensureStreamAndGroup` call per active subscription), so the
registration completes whenever Redis returns. `subscribe` still throws for a closed bus.

Two existing cases in `eventBus.connectionRecovery.test.ts` retried immediately; they now advance
past the window, which is the behaviour the item asks for. New `eventBus.connectionCooldown.test.ts`
(3 cases, fake timers): no new attempt inside the window and one after it; a publish during the
outage returns promptly, makes no second cycle and a strict publish still reports the failure; two
subscribers registered during the outage both receive a TICKET_CREATED once Redis is back.
`packages/event-bus` 17 files / 44 tests pass.

**`server/src/lib/eventBus/subscribers/slaSubscriber.ts` — a failed publish no longer drops the
clock.** Both publish-then-dispatch sites (TICKET_CREATED, TICKET_CLOSED) dispatched the SLA backend
actions only after the stage event was published, so a transport failure left a committed SLA with
no timer, or a resolution the clock was never told about. Both now keep the publish error, dispatch
the actions, and then raise it — so delivery recovery still redelivers (the operator's note of
2026-11-25 stands) and the actions are not lost. The redelivery dispatches the same action for the
same ticket: `TemporalSlaBackend.startSlaTracking` treats `WorkflowExecutionAlreadyStartedError` as
started (pinned in `ee/server/src/lib/sla/__tests__/TemporalSlaBackend.test.ts`) and the completion
is a signal, so nothing runs twice. The two sites at ~393 and ~541 dispatch without publishing and
needed nothing.

Three existing cases asserted the old "no dispatch on publish failure" and now assert the new
behaviour, including the completion-recovery suite that runs the real resolution service against
SQLite. `server/src/test/unit/sla` 5 files / 119 tests pass; `itilSlaContract`, `itilCleanupContract`
and `itilBoardFieldRulesGuard` 48/48.

The Tin Man's clock kept ticking even when the messenger lost the letter — and the Scarecrow stopped
sending a new messenger down the road every single minute. ⏱️📮

## Round of 2026-11-30: the inbound fall-back now says what it did (mc15)

Item 7a of the note. Inbound email keeps the fall-back — no incoming ticket is ever refused for a
board-owned field — and what was missing was the trace: a swapped priority or a dropped category
left only a `console.warn` in `createTicketFromEmail`.

The entry is written where the fall-back is **decided**, not per caller:
`TicketModel.applyBoardFieldRules` now returns the adjustments it made under the fall-back policy
(`describeBoardFieldFallback`, which snapshots both names so the line still reads after a rename),
and `createTicket` writes one `TICKET_BOARD_FIELD_ADJUSTED` activity row after the insert, with the
source matching how the ticket arrived (inbound email, workflow, client portal, API, system). A
field the caller left empty is not recorded: only a value that was configured can have been
repaired. The write never fails the create.

> Corrected by the round below: this paragraph claimed that *every* automated create path got the
> entry from that one place. The paths that reach the funnel with their configured values do —
> inbound email, the webhook, telephony, renewals, workflow `tickets.create`, the AMP applier — but
> the RMM and Huntress creators insert their own row and never reach it, and the ticket-only
> service-request provider pre-resolved the priority, so the funnel saw a value that already fitted.
> They are covered as of the next round; the decision and the write now live in their own module.

`createTicketFromEmail` lost its own pre-resolution (it would have hidden the adjustment from the
funnel) and now reads `priority_id` back from the created row for its own CREATED entry, which is
what F147 asked for. Its pin in `itilInboundDefaultsPriority.contract` and the guard's writer list
follow the new shape.

Rendering: `TicketActivityTimeline` describes the entry ("… saved this ticket with the board's own
values" plus "priority: Own Low → P3 - Medium" per adjustment), gives it an icon and a filter
option. Four new keys in all 11 locales (es usted-only, nl "bord"); `find-missing-i18n-keys`,
`audit-all` and template parity pass.

Checks: `itilCreateWriters` 24/24 including the three new T318 cases (ITIL board, a board with the
tenant's own priorities, a dropped category, and nothing recorded when the values fit); the ITIL
integration set (`itilSecondBoardSurfaces`, `itilUpdateWriters`, `itilImpactUrgency`,
`itilBoardLifecycle`) 94/94; the five writer/guard contract suites 68/68 after re-pinning the
multi-line `applyBoardFieldRules` call; `guard:ticket-board-field-rules` OK; `shared` and
`packages/tickets` typecheck clean. The suite's cleanup now also clears `ticket_audit_logs`, which
the new row references.

The Wizard still let every traveller through the gate, but the Guardian finally wrote in the ledger
which pair of spectacles he had handed out instead of the ones they asked for. 👓📖

## Round of 2026-11-30: what this round did not reach (mc15)

Items 0 and 1–7a of the operator's note of 2026-11-30 are done and committed (item 0's merge of
current `origin/main` was made on the host as `177d5da31a`; the after-merge checks relevant to the
files this round touched were run: `lint:migrations` 0 violations, the i18n checks, the board-field
guard, the ITIL suites named in each section above). Open, in the note's own order:

- **Item 7b — the category migration's JSON writes.** Not started. Three changes are asked for:
  each changed JSON row written in its own short transaction that locks the row, reads it again and
  applies the swap to what it just read (so an admin's save in the gap is not overwritten); the
  `replace` journal row written *before* the swap it describes, without duplicating on a re-run
  (today `migrateTenant` step 4 journals after `repointBoardReferences` has finished a whole
  board); and a check of this migration's DDL against the repository's convention for lock
  timeouts on `categories` and `tickets`. The eight `repoint*` helpers in
  `server/migrations/20261124120000_itil_categories_per_board.cjs` and the journal call in step 4
  are where this lands, with the two stop/re-run tests the note names.
- **Item 8 — the lower-priority list.** Not started: the ITIL board without its standard set (the
  AMP import's board creators and the window between the migration and the cutover), the published
  API text for board create/update/delete and the undocumented 409, and the half pair of Impact and
  Urgency a ticket template can still be saved with.

Item 7c and 7d needed no code and are in the PR body's deploy notes, with 7a's release-note line
and item 1's; item 9's Testing section lists what ran this round and says plainly that the
REST-created ticket's SLA clocks were proven on an isolated event bus, not by a browser check.

## Round of 2026-11-30: how the category migration writes (mc15)

Item 7b of the note. Three changes in
`server/migrations/20261124120000_itil_categories_per_board.cjs`, no change to what the migration
produces (all 31 existing cases still pass unchanged).

**Concurrent saves.** Each JSON site read the whole tenant and wrote the changed rows back whole
later, so a save that landed in that gap was overwritten. Every JSON write now goes through
`swapJson`: the row is locked (`forUpdate`), its value is read **again**, and the swap is applied to
what was just read. The condition that decides whether the row belongs to this board is part of the
document in every case — the view's `boardId`/`boardIds`, the RMM settings' `boardId`, the webhook's
quoted board literal, a recurring override's effective board, a workflow step's fixed board — so
each one moved into the `apply` closure and is re-checked against the fresh read. The outer loops
keep their scans, now only as a candidate filter on a throwaway copy.

**Journal order.** `migrateTenant` step 4 journalled after `repointBoardReferences` had finished a
whole board. The `replace` row is now written by `journalPen.before`, inside the swap's own
transaction and ahead of the write, so the two commit together; the pairs already in the table are
loaded once per tenant (`journalledReplaces`), so a re-run of a half-finished step adds nothing
twice. The same reasoning applied to step 3's `insert`, which journalled *after* the insert: the id
is now minted first and `journalThenWrite` puts the journal row in ahead of it (a stop between the
two used to leave a copy `down()` would not remove, and a re-run would not journal it because the
link was already there). `flag`, `reparent` and `unflag` already journalled first and are now
atomic with their write. `down()` passes a `silentPen`: it is undoing the rows it reads.

**Lock timeouts.** The repository has a convention for a busy table and this migration did not
follow it: `SET LOCAL lock_timeout` in the writing transaction (`20261118120000`), or the savepoint
variant for DDL inside a migration transaction (`20261026090000`, `20261029140400` and six others —
the savepoint form cannot be used here because this migration has `transaction: false`, where
`SAVEPOINT` is not valid). `withShortTransaction` is the one helper: 2s `lock_timeout`, up to three
attempts on `55P03`/`40P01`/`40001`. It wraps every row write of step 3, 4 and 5 and the two
`categories` DDL statements (add column in `up()`, drop in `down()`).

Gotcha for the next reader: a `WHEN (pg_trigger_depth() = ...)` guard on a trigger used to simulate
the concurrent save must be `= 0`. The WHEN clause is evaluated before the trigger function is
entered, so the depth is still the caller's; `= 1` never matches and the trigger silently never
fires.

Checks: `itilCategoriesPerBoardMigration.integration.test.ts` 34/34 (31 existing + T319–T321) on
this slot's Postgres; `lint:migrations` 0 violations, 0 stale annotations (four R5 annotations became
stale when their writes moved into callbacks and are now plain comments; `swapJson`'s write needed an
UNRESOLVED annotation, since its table name is a parameter of the helper).

The Queen's gardeners learned to look at the rose again before painting it, and to write in the book
before they picked up the brush. 🌹📓

## Round of 2026-11-30: an ITIL board without its standard set, and the guard's reach (mc15)

Item 8, first bullet. Read in the code before changing anything.

**What can produce such a board.** Of the three candidates the note names, only one is real:

- *The AMP import's board creators* cannot. `AmpWorkspaceImportService` inserts its "Imported
  workspace" board with `board_name` and `is_default` only, and the generic `work_boards` projection
  in `workspaceAppliers.ts` carries the two fields its spec declares (`name`, `description` —
  `packages/migration-spec/src/workspace.ts`, `WORKSPACE_MAPPING`). No AMP field maps to
  `category_type` or `priority_type` anywhere in the import or the spec, so both boards take the
  column default `'custom'` (20250916120000) and need no standard set. Imported priorities carry no
  standard flag and imported categories arrive without a board. T322 pins all of that in the suite
  that actually imports a workspace, so a new AMP field cannot change it quietly.
- *A board created by the previous version between the migration and the cutover* can, and nothing
  gave it its set: the old per-board step did not exist, and after the cutover only create and the
  type switch reach the seeding. F158 adds the third reach in the same module: `updateBoardCore`
  runs `copyItilCategoriesToTenant` for a board that is and stays ITIL. It is the same idempotent
  ensure the create uses (keyed by `standard_category_id`, scoped to the board, two reads and no
  write once the set is there), so saving such a board repairs it. The residual window is named in
  the PRD: a board nobody saves keeps an empty category list until it is saved or switched.

**The AMP ticket writer and the guard.** `quietCoreApplier.ts` inserts ticket rows with
`board_id`, `priority_id` and `category_id`, and the guard could not see it: both the table name
and the row reach `own.table(table).insert(values)` through variables, one of them assigned in a
branch. The guard now resolves one hop by name (`collectLocalLiterals`), which across the whole
repository found exactly that one writer and no false positive. It is allow-listed with its reason
rather than routed through the rules: its board, priority and category are all rows the same import
created, and the fall-back policy would *drop* every imported category (they arrive without a
board, so R2 rejects them against the ticket's board) — a worse outcome than leaving a create-only
projection alone, and `TicketModel.createTicket` would not keep the AMP number, the migration
source or the closed state either. Four fixtures (T324) cover the new call forms.

Checks: `itilBoardLifecycle.integration` 15/15 including T323 (reverting the `updateBoardCore`
branch fails it); `itilBoardFieldRulesGuard` 38/38 including the four new fixtures;
`guard:ticket-board-field-rules` OK. T322 lives in `ampWorkspace.db.test.ts`, which needs an
isolated `amp_*_test` database; not run this round — see the round summary.

The Scarecrow looked for a brain in the two places it could not be and found it in the third. 🧠🌾

## Round of 2026-11-30: what the published API says about a board (mc15)

Item 8, second bullet. The three descriptions were checked against the code, not re-worded.

What was untrue:

- **Delete** said "This will fail if the board has associated tickets", which is one of eight
  blockers (`deleteBoardCore`: the default board, inbound email routing, a dedicated sender route,
  a template, a live recurring schedule, a checklist apply rule, a canned response, a live
  co-managed relationship, then tickets), and promised that deleting the last ITIL board "releases
  the ITIL categories and priorities it held and retires the auto-created ITIL Standard SLA policy"
  — which REST never does: `BoardService.delete` passes `cleanupItil: false` with
  `confirmLastItilBoard: true`, so step 8b is skipped and both survive. The board's own categories
  do go with it, except one a ticket on another board still holds. All of that is now in the text.
- **The 409 was undocumented.** Every blocker above becomes a `ConflictError` in
  `BoardService.delete` (create and update refusals are `ValidationError` → 400, `not_found` →
  404), and the delete response list had 200/401/404 only. A 409 entry is there now, following the
  shape the other routes use.
- **Update** omitted what a switch does besides moving the two columns: switching to ITIL seeds the
  tenant's ITIL priorities and the board's own categories, switching to custom is refused when the
  tenant has no priorities of its own (`NO_OWN_PRIORITIES_MESSAGE`), and either way the board's
  default priority is re-picked to fit the new kind.
- **Create** was right about the result; it now also names where the statuses come from
  (`ticket_statuses`, `copy_ticket_statuses_from_board_id`, or the standard set) and that a
  `default_priority_id` of the other kind is refused.

The MCP and chat registries do not read the OpenAPI text for these two routes: they take it from
the hand-maintained override file `ee/docs/api-registry/lookups.json`, which still told callers
"After creating a board, create at least one status for it via POST /api/v1/statuses so tickets can
be assigned to the board" — behaviour this card removed when the one create began seeding statuses.
Both overrides (create, update) are corrected there; the delete text flows from the route file.

Artifacts regenerated, not hand-edited: `generate:openapi` (ce + ee) and `mcp:registry:generate`.
`generate:pseudo-locales` also rewrote five keys this card added in earlier rounds (`xx`/`yy`), whose
committed values came from a different character mapping than the generator now produces; those are
regenerated too, so `artifacts:check` has nothing left to report.

The White Rabbit's proclamation finally matched what the court actually did with the tarts. 🐇📜

## Round of 2026-11-30: half an assessment on a ticket template (mc15)

Item 8, third bullet. A template carries `itil_impact` and `itil_urgency` (`templateColumns`,
`ticketTemplateActions.ts`), and nothing checked that it carries both: saved with one half, the
template looked fine and every occurrence failed later, where no admin reads the error.

The check went where the other template/schedule reference checks live —
`findTicketFieldReferenceProblems` — rather than into the action, because that one function is what
the template save, the template read (the editor lists its problems), the schedule save and each
generated occurrence all call. `TicketFieldReferenceFields` gained the pair as optional fields, so
the two template call sites that pass the whole row (`{ fields: input }`, `{ fields: template }`)
pick it up with no change; `resolveTemplateTicketFields` does not carry the pair, so the schedule
paths are unaffected for now and `resolveTicketPriorityFieldsOrThrow` stays their backstop.

Scoped to `boardFieldKind(board.priority_type) === 'itil'`: a board with the tenant's own
priorities does not price them from the pair, so half a pair there is not this rule's business and
refusing it would be a new refusal. No new text either — the shared rule's message is now the
exported `IMPACT_URGENCY_TOGETHER_MESSAGE` (with `IMPACT_URGENCY_TOGETHER_KEY` beside it), so the
interactive refusal and the template refusal read the same words, already in all 11 locales.

`TicketTemplateReferenceProblem.field` gained `itil_impact`/`itil_urgency`; the editor renders the
problems as a list of messages (`TicketTemplateEditor.tsx`, one `<li>` per problem), so no control
mapping needed changing.

Checks: `priorityBoardType.integration` 13/13 with the new T325, which drives the real
`createTicketTemplate`/`updateTicketTemplate`; reverting only the new condition fails it.
`packages/tickets` typecheck clean after `build:shared`.

Tweedledum and Tweedledee were finally stopped at the door together, instead of one of them being
sent in to fail at the party. 👬🚪

## Round of 2026-11-30: two suites the earlier rounds could not see (mc15)

Both failures were this branch's own, and both were invisible from the lane the round that caused
them ran.

**`migrations/__tests__/itilCategoryCompatibility.test.ts`** (T256, T263) aborted on
`SET LOCAL lock_timeout = '2s' - near "SET": syntax error`. The lock-timeout round
(`077e28da8f`) wrapped every row write and both `categories` DDL statements of the category
migration in `withShortTransaction`, and that suite runs the migration's real
`migrateTenant`/`revertTenant` through the connectionless SQLite fixture, which hands SQL to
`node:sqlite` after rewriting only `$n`, the three casts and `now()`. `SET LOCAL` is not the only
clause of that round with no SQLite equivalent: `swapJson`'s re-read uses `forUpdate()`.

The fixture is where this belongs, not the migration — a migration must not know a test's engine.
A single in-memory connection has nothing to contend with, so both clauses are meaningless there:
`itilSqliteKnex` now answers any `SET …` as a no-op and strips a trailing row-lock clause
(`FOR UPDATE`/`NO KEY UPDATE`/`SHARE`/`KEY SHARE`, with `OF`/`NOWAIT`/`SKIP LOCKED`) from the read
it decorates, which still returns the same row. What those clauses actually guarantee stays covered
by `itilCategoriesPerBoardMigration.integration.test.ts` on Postgres, including its concurrent-save
trigger. All 23 consumers of the fixture were re-run.

**`ee/server/src/__tests__/unit/sla/slaSubscriber.pauseRecovery.test.ts`** (T278) still asserted the
contract F155 replaced. `0ba1d7c237` stopped the subscriber from skipping the SLA backend actions
when the post-commit stage publish fails — the committed SLA gets its timer, the publish error is
raised afterwards — and updated the two CE suites in the same commit; `ee/server` is outside
`server/vitest.config.ts`'s include globs, so the round's `server/src/test/unit/sla` run never
loaded this one.

Updated, not loosened. The failing delivery now has to start the clock and signal the pause
(`calls` is `['start', 'pause']` before the redelivery, and `['start', 'pause', 'start', 'pause']`
after), and what the redelivery adds is pinned where it is worth pinning: the two starts carry the
same workflow name and id, the first carries no `recoveryTiming` because it starts the clock it
just created, and the second carries the committed snapshot — `sla_started_at`, both due times,
`totalPauseMinutes` 0 and the `sla_paused_at` the first transaction wrote. The committed row and
the single `sla_started`/`sla_paused` audit pair are unchanged by the replay, which is what T278 is
about. The three recovery tests that read the worker's input now read the *last* start call rather
than index 0, since index 0 is the failed delivery's fresh start; a resolved ticket still gains no
second start.

Checks: the compatibility suite 6/6, every other fixture consumer (server 22 files / 259 tests
including all of `src/test/unit/sla`, `shared`, `documents`, `inventory`, `co-managed`) and
`ee/server` `src/__tests__/unit/sla` 10/10.

The White Rabbit's watch has no mainspring in Wonderland, so nobody there can be late — and the Tin
Man's clock was wound before the messenger ever set out. 🐇⏱️

## Round of 2026-11-30: the remap probe met a knex double that could not say "not null" (mc15)

`server/src/test/unit/workflow/assetMaintenance.test.ts` failed two of its rejection rows on this
branch (`rejects ticket creation with an unknown category` and `… with an category on another
board`): both expect `VALIDATION_ERROR` and both got `INTERNAL_ERROR`. The suite stands up its own
`@alga-psa/db` double — a small query object with `where/forUpdate/limit/select/first/insert/
update/onConflict/ignore/returning/then` — and `translateStandardCategoryForBoard`
(`shared/lib/tickets/boardFieldRules.ts`) asks `itil_category_remap` for a journaled standard
identity with `.whereNotNull('standard_category_id')`. The double had no such method, so a
`TypeError` left the handler and the action's error mapping collapsed it to `INTERNAL_ERROR` —
exactly the collapse F152/T313 exists to prevent, arriving from a call the refusal suite does not
reach. The third row (`subcategory whose parent is missing`) never got that far: its category is on
the selected board, so the translation returns before the probe.

The probe stays. A category id that no longer exists is precisely when the journal is worth
reading: board deletion records a standard copy's identity before removing the row, and the
category migration clears the flag and link on custom and boardless rows while settings keep their
ids. Skipping the lookup for an id that no table holds would silence D9's translation for the very
callers it was written for. So the double learned `whereNotNull` (a list of columns that must be
present, applied beside the equality conditions), and the suite gained the positive case that was
missing: the action is handed another ITIL board's copy of a standard category and then an id that
only the journal still knows, and both create the ticket with the selected board's own copy; a
journal row whose `standard_category_id` is null translates nothing, so the board check refuses as
before. 51/51.

The Cheshire Cat may vanish and leave only his grin, and the grin is still enough to tell you which
cat it was. 😼🗂️

## Round of 2026-11-30: a retried swap that journalled nothing (mc15)

Item 1 of the note, confirmed in the code and then by test. `swapColumn` and `swapJson` built the
`pending` set **outside** `withShortTransaction` and handed the same set to every attempt.
`journalPen.before` skips a pair already in `pending`, so after an attempt that journalled the pair
and then lost the row to the 2s `lock_timeout` (`55P03`, the code the helper retries), the rollback
took the journal row with it while the set still held the key: the retry skipped the insert, the
UPDATE committed, and `settle` promoted the key to `known`. References moved with no `replace` row,
`down()` would leave them on the board's copies and then delete those copies, and a re-run could not
journal them because the old ids were gone. The `tickets` UPDATE is exactly where a lock wait happens
while the previous version is still serving, so this was the realistic path.

**Fix.** The set is created inside the attempt and returned from it, so `settle` only ever promotes
the keys of the attempt that committed; a rolled-back attempt leaves nothing behind in memory either.
`swapJson` returns `{ replaced, pending }` from the transaction for the same reason. The header
comment's sentence about a stop leaving no change `down()` cannot see now also says what happens on
a retry, and `journalPen`'s own comment says "one attempt" rather than "this transaction".

**The seam the tests use.** A second connection holding a row lock past the 2s bound reproduces it
but depends on timing; the smallest deterministic equivalent is a `BEFORE UPDATE` trigger that raises
`55P03` on the **first** row-touching UPDATE of the table, counted with a **sequence** — `nextval`
survives the rollback of the transaction it aborted, so the retry passes the trigger and commits,
which is precisely the first-attempt-fails shape. T326 does this on `tickets` (a column site) and
T327 on `list_views` (a JSON site); each asserts the retry ran (the sequence reached 2), that exactly
one `replace` row exists for the pair, and that `down()` puts the reference back on the old id. Both
fail on the pre-fix code with "expected [] to have a length of 1" — no journal row at all. They are
skipped on Citus, where a trigger on a distributed table needs `citus.enable_unsafe_triggers`; what
they cover is the migration's own bookkeeping, not Citus.

Checks: `itilCategoriesPerBoardMigration.integration.test.ts` 36/36 on this slot's Postgres.

The painters were made to write each rose in the book again when the first page tore out. 🌹🔁📓

## Round of 2026-11-30: the three paths the trace did not reach (mc15)

Items 2 and 3 of the note.

**What was true before this round.** `TICKET_BOARD_FIELD_ADJUSTED` was written by
`TicketModel.createTicket` from what `applyBoardFieldRules` had changed, so a path only got the entry
if it handed the funnel the values it had been configured with. Checked, caller by caller:

| path | reaches the funnel with the configured values? |
| --- | --- |
| inbound email (`createTicketFromEmail`), inbound webhook (`inboundActions`), workflow `tickets.create`, telephony `autoTicketFromCall`, renewals (`renewalTicket`), AMP applier (`entityAppliers`) | yes — they pass the configured priority/category straight in, nothing pre-resolved |
| `shared/rmm/alerts/ticketCreator.ts` | no — resolves the priority with `policy: 'fallback'` and inserts the row itself |
| `ee/server/src/lib/integrations/huntress/incidents/ticketCreator.ts` | no — resolves priority, category and subcategory itself and inserts the row itself |
| `server/.../builtins/ticketOnlyExecutionProvider.ts` | partly — the category reached the funnel, the priority was pre-resolved, so a swapped priority left no entry |

**One decision, one writer.** `shared/lib/tickets/boardFieldFallbackTrace.ts` now owns both halves:
`describeBoardFieldFallback(conn, tenant, configured, used)` decides what counts, and
`recordBoardFieldFallback(trx, tenant, trace)` writes the one entry and never fails the create. The
funnel captures the configured values before the rules resolve them in place and calls it after the
insert (`applyBoardFieldRules` no longer returns anything); the two direct writers call the same
function with what they were configured with and what their row holds. The service request keeps its
pre-resolve purely as the "no priority available" failure and now hands the funnel the **configured**
priority and Impact/Urgency, so the funnel applies the same rule once more and reports it — no third
copy of the decision.

**A translation is not a repair (item 3).** The old rule compared ids, so a standard category held
for another ITIL board — which R2 moves to this board's own copy of the same standard row — was
reported as an adjustment and the timeline read "category: Hardware → Hardware". The ticket has the
category that was configured. The rule is now: a configured category is recorded only when the row
came back **without** one (`used` is null). That is exact rather than a name comparison, because the
only way `prepareTicketCreateFields` returns a different non-null category id is R2's translation —
including the journal-identity case, where the configured row no longer exists at all. A dropped
category and a swapped priority are recorded as before.

Allow-list: the new module reads `priorities` and `categories` by id to name them, which is the
guard's existing "reads one named row to label it; the choice itself was made through the rules"
reason.

Tests (`itilCreateWriters.integration.test.ts`, 28/28): T328 an RMM alert whose rule names a
wrong-family priority, on an ITIL board and on a board with the tenant's own priorities, plus a rule
that fits (no entry); T329 a Huntress incident with a wrong-family priority *and* a category of
another board in one entry, plus an incident naming the other ITIL board's copy (no entry, it was
translated); T330 a ticket-only service request with a wrong-family priority, plus one that fits;
T331 the translation half at the funnel — a create that also swaps the priority records only the
priority, and a translation on its own records nothing.

Also checked: `itilSecondBoardSurfaces` 44/44, `ticketCreatedEventCoverage` 20/20,
`ticketOnlyProviderSavepoint` 3/3, `serviceRequestTicketOnlyProviderValidation` 7/7, the EE
`huntressIncidentProcessor` + `rmmAlertPipeline` 34/34, shared `lib/tickets`+`models`+`rmm` 243/243,
`itilCreateWritersContract` + `itilBoardFieldRulesGuard` 50/50 (the create-call pin follows the
one-line call), `guard:ticket-board-field-rules` OK, `shared` typecheck clean.

The Guardian's ledger now also records the spectacles handed out at the side gates — and no longer
claims he swapped a pair for the very same pair. 👓📖🚪

## Round of 2026-12-01: main came in again, and three fixtures had to learn its new seams (mc15)

The note of 2026-12-01, whose whole scope is "bring main in and keep the branch green".

**The merge.** `origin/main` (119 commits past the previous merge) was merged into the branch as a
merge commit; the host had already run it in this worktree before the round started, so it was not
redone. Three files conflicted, all three in `packages/tickets`, and all three from main's
co-managed seat-authorization work (`alga-2026-0003427`):

| file | main's commits | main's hunks | how it was resolved |
| --- | --- | --- | --- |
| `actions/board-actions/boardActions.ts` | `ec5761ba84`, `ccb5081e4d` | `getAllBoards` answers a resolver-governed subject from its ticket read scope; new `getBoardsForOperation`, with its own `ticket:<operation>` check | both kept verbatim next to the card's lifecycle extraction (`createBoardCore`/`updateBoardCore`/`deleteBoardCore` and the named `checkBoardMutationPermission`); the two listings are reads, so no rule of this card applies to them |
| `actions/optimizedTicketActions.ts` | `ec5761ba84`, `e966a84ce2`, `6ed8d9ba0f` | `onDestinationBoards` on the ticket screen's statuses/boards, `markAssignableAgents`, `projectTicketWatchList`, and `onReadableBoards` on the form-options statuses/boards/categories | main's narrowing wraps the query, the card's R9 de-duplication stays on its result: `onReadableBoards(tenantScopedTable(trx,'categories',tenant))…then(rows => standardCategoryFilterOptions(await attachRetainedCategoryFilterIds(...)))`. Boards a seat may not read drop out first, then one entry per standard category survives for the boards that are left |
| `actions/ticketCategoryActions.ts` | `ec5761ba84` | `narrowCategoriesToReadableBoards` on `getTicketCategories`/`getAllCategories`, `mayReadBoardOptions` on `getTicketCategoriesByBoard`, and the board-mutation policy on `createTicketCategory` | all kept, with the card's rules after them: the loaders still attach retained filter identities, `getTicketCategoriesByBoard` still answers from `listCategoriesForBoard` (board_id, not the flag), and `createTicketCategory` keeps `assertBoardAcceptsNewCategory` and the parent-board check |

Nothing merged out: `git diff 3ce68f293f..HEAD` on the three files shows only main's additions, and
`git diff 8ad93b24c2..HEAD` only the card's.

**Files that merged clean and still had to be read.** `ticketActions.ts`,
`ticketImportActions.ts`, `QuickAddTicket.tsx`, `TicketInfo.tsx`, `BentoHero.tsx`,
`entityAppliers.ts`, `emailWorkflowActions.ts`, the workflow `businessOperations/shared.ts` and
`tickets.ts`, and `readCoveragePinned.ts`. Main touched all of them, none of its hunks reads or
writes `priorities` or `categories` except the label lookups in `tickets.ts`
(`lookup('priorities', …)`, `lookup('categories', …)`), which it put behind its new field
allow-list and which the guard already allows as label reads. The card's own lines are all still
there: `isBoardFieldRuleError` in `rethrowAsStandardError`, `['board_id']` on `tickets.create`'s
priority picker, `boardFieldPolicy: 'fallback'` and the `createdTicket.priority_id` response, and
the two `activityStatusActions` read-coverage entries. Main replaced the `registry.register` +
`requirePermission` shape around the ticket actions with `registerAuthorizedTicketAction`, which is
main's change as main wrote it; the card has no code in that shape.

**Three of the card's suites broke on main's new reads, and one pin did.** All four are fixtures or
static contracts, no product rule changed:

- `itilCategoryOwnership`, `itilReviewCategoryMutations`, `itilCategorySettingsMutations`. The
  connectionless SQLite fixture has no `user_roles`, so `readableBoardIdsForOptions` threw inside
  the loaders ("no such table: user_roles" → the screen's "could not fetch categories"), and the
  mocked user had no `user_type`, so main's board policy refused every create as
  `errors.settings.updateDenied`. Both are seams, mocked the way main's own
  `statusActions.portalSelectable.test.ts` mocks them: `@alga-psa/shared/lib/boardOptionAccess`
  answers `null`/`true` ("a plain MSP caller is unrestricted") and the fixture's user is
  `user_type: 'internal'`, which is what an MSP admin is on these screens.
- `permissionCoverage.contract.test.ts` reported `createTicketCategory` as an action that touches
  tenant data and reaches no permission check. True as written: the merge replaced the card's
  `hasPermission(user,'ticket_settings','update',trx)` with main's
  `evaluateBoardMutationPolicy(user,'update',hasPermission,trx)`, which is the stronger check
  (principal *and* permission) but passes its checker as a value, so the analyzer sees no call. The
  card already met this exact problem in `boardActions.ts` and solved it there with a named
  wrapper; `ticketCategoryActions.ts` now has the same one, `checkCategoryBoardPermission`, and
  calls main's policy through it. No behaviour change, no new pin.

**Checks run after the merge** (all on this slot):

```
npm run guard:ticket-board-field-rules          OK
npm run lint:migrations                         0 violations, 10 annotations honoured, 2 files
npm run artifacts:check                         clean (0 drifted, OpenAPI additive) — CE 1262 / EE 1306 routes, CE 895 / EE 894 registry entries, 106 pseudo-locale files
npm run test:i18n                               OK
packages/tickets  npx tsc --noEmit              clean
shared            npx tsc --noEmit              clean
```

| suite | result |
| --- | --- |
| `server` ITIL unit suites (25 files) | 200/200 |
| `itilSecondBoardSurfaces` | 44/44, no expected-fail rows |
| `itilCreateWriters` / `itilUpdateWriters` | 28/28 / 24/24 |
| `itilImpactUrgency` / `itilBoardTypeSwitch` / `itilSlaPolicy` | 12/12 / 12/12 / 9/9 |
| `itilCategoriesPerBoardMigration` | 36/36 (needs `TEST_DB_PORT=5432` on this slot; the default 5472 of `.env.localtest` has nothing listening, and the suite skips rather than fails) |
| the three conflicted files' suites (`board-actions/**`, `optimizedTicketActions.*`, `ticketCategoryActions.copy`) | 16 files, 150/150 |
| `permissionCoverage` + `readAuthorizationCoverage` contracts | 13/13 |
| tenant table manifest goldens (`packages/db`, `ee/temporal-workflows`) | 29/29 + 10/10 — main added no tenant table, so the counts stand |

Migration order after the merge: main's `20261124090000_repair_contact_client_admin_flag_role_writers`
sorts before this card's two, and its `20261128120000_add_ticket_external_ref_lookup_index`,
`20261128120000_amp_workspace_import`, `20261128120100_validate_amp_workspace_constraints` and
`20261130120000_widen_ticket_audit_logs_entity_id` after them; nothing collides and the card's two
still sort after everything that existed when they were written.

Slot: the card's database had the card's two migrations but not main's new ones, so
`npm run migrate:ee` ran them there (batch 64, 6 migrations, the contact-flag repair reporting
"1 tenant(s) scanned, 0 cleared, 0 set"), and `npx nx build-deps server` rebuilt the 67 package
targets — main's `packages/authorization` gained an `./operationScope` export whose `dist` did not
exist in this worktree yet.

The Red Queen's garden was re-measured after the hedges moved again, and the only thing the painters
had to redo was the label on one gate. 🌹📏🚪

## Round of 2026-12-01: one picker reached across the feature line (mc15)

A CI-fix round, scope "make the red check green": the `ext-v2 guardrails` job's ESLint step failed
with a single error, and it was this card's.

**What broke.** `priority-pickers` (`8733266656`) wired the surveys trigger form to the one client
helper by importing `@alga-psa/tickets/lib/boardDefaultPriority`. Both packages are vertical, so
`custom-rules/no-feature-to-feature-imports` refuses the edge: *Feature package "surveys" must not
import feature package "tickets"* (`packages/surveys/src/components/triggers/TriggerForm.tsx:32`).
The rule reads only the import specifier, so the fact that the implementation already lives in
`shared/` and `@alga-psa/tickets/lib/boardDefaultPriority` is a four-line re-export did not help.

**The fix.** The form now imports `filterPrioritiesForBoard` from
`@alga-psa/shared/lib/tickets/boardPriorityOptions`, the same copy the from-asset dialog takes
(F092 / R3 unchanged — one helper, one family rule, no second filter). `shared` is horizontal, so
the edge is legal; `shared/tsup.config.ts` and `shared/package.json` already publish that entry,
and `tsconfig.base.json` maps `@alga-psa/shared/*` to the source, so no new export, dependency or
build step was needed. The helper's own doc comment in
`shared/lib/tickets/boardPriorityOptions.ts` already said it lives in `shared` for pickers on both
sides of the build graph; surveys is the second reason, now for layering rather than for a cycle.

**So it cannot grow back.** T177's build-graph assertion in
`server/src/test/unit/itilPriorityPickersContract.test.ts` now covers the surveys form too: the
file must import the `shared` path, and nothing under `packages/surveys/src` may import
`@alga-psa/tickets`. No feature or test changed state, so `features.json` and `tests.json` stand.

### Verification for this round

```
npx eslint packages/surveys/src/components/triggers/TriggerForm.tsx --quiet   exit 0
npm run lint -- --quiet                 exit 0 (the job's own step, whole repo)
npm run guard:ext-v2                    OK (the job's other step)
packages/surveys  npx tsc --noEmit      clean
server  itilPriorityPickersContract     8/8
```

The signpost pointed over the fence at the tickets garden; it now points at the shared crossroads,
where every picker reads the same word. 🪧🌿💚

## Round of 2026-12-01: the board row was read twice on every ticket write (mc15)

A CI-fix round, scope "make the red check green": `hot-path-budget` failed, and it was this card's.
`server/src/test/contract/hotPathQueryBudget.db.test.ts` runs the canonical 18-step scenario and
compares each step's statement and lock count against the committed
`hotPathQueryBudget.json`. Two of its six tests failed; the first assertion to trip named
`seat-flag-off/ticket.open` (committed 29, measured 28), and the month-end test's diff listed the
three steps that moved on CI: `ticket.open` 29 → 28, `ticket.update` 16 → 17, `ticket.boardMove`
31 → 33.

**What the numbers were saying.** One step got cheaper and two got dearer, and the two dear ones
were a duplicate read, not new work:

* `resolveTicketPriorityFields` loads the board (R3 needs its `priority_type`) and then hands the
  candidate priority to `resolvePlainPriority` → `findBoardFieldProblems`, which loaded *the same
  board row again* on the same transaction. Every priority-touching write paid two reads of one
  row (`ticket.update` +1, `ticket.boardMove` +1).
* `findBoardFieldProblems` read the board unconditionally, even for a candidate that names neither
  a priority nor a category — the shape `prepareTicketFieldPatch` passes in its category branch
  when a board move does not name a category. The row was read and never looked at
  (`ticket.boardMove` +1).
* `ticket.open` lost a statement for the right reason: `getConsolidatedTicketData` used to read
  `boards.category_type` and then branch between two category queries; it now calls
  `listCategoriesForBoard` (R2 — a board's categories are the rows it owns, ITIL or not), which is
  one query with no board read at all.

**The fix.** In `shared/lib/tickets/boardFieldRules.ts`, `findBoardFieldProblems` reads the board
lazily, at most once, and only when a priority or category is actually compared against it; it also
takes an optional already-loaded board row, which `resolvePlainPriority` now passes (it holds the
row). No rule, message, or refusal changed — the board row is only ever used to describe a
mismatch. `prepareTicketCreateFields` gets the same saving for free on a create with no category.
With that, `ticket.update` is back to main's 16 and `ticket.boardMove` to main's 31, so the only
budget line this card moves is the improvement: `ticket.open` 29 → 28 (and `totals.statements`
503 → 502, plus the two `neutrality` posture entries, which the runner requires to equal the
baseline). No feature or test changed state, so `features.json` and `tests.json` stand.

**Gotcha for the next person who runs this locally.** The job runs with no `.env`, so it measures
the CE edge (`"edge": "ce"` in the snapshot). A worktree's `server/.env` sets
`NEXT_PUBLIC_EDITION=enterprise`, and `writeTicketActivity` adds
`SELECT record_co_managed_trial_ticket_work(...)` for an enterprise UI write — exactly one extra
statement on the five steps that write a ticket activity (`ticket.update`, `ticket.boardMove`,
`comment.add`, `comment.edit`, `comment.scheduledEnqueue`). Measuring locally without
`NEXT_PUBLIC_EDITION=` therefore reads five false increases. `HOT_PATH_BUDGET_TRACE=1` prints each
step's SQL, which is how the duplicate board read was spotted.

### Verification for this round

```
NEXT_PUBLIC_EDITION= TEST_DB_TEMPLATE_CLONE=0 npm run budget:hot-path    6/6 (the job's own step)
server  itil{BoardFieldRulesGuard,Update/CreateWritersContract,CategoryOwnership,
        ReviewLocalizedErrors,InboundDefaultsPriority} + shared rules units   98/98
server  itilBoardFieldRules.integration                                  27/27
npm run guard:ticket-board-field-rules                                   OK
shared  npx tsc --noEmit                                                 clean
```

Two gardeners had been sent to look at the same gate, and one of them was being asked about a gate
nobody had mentioned; now one goes, once, and only when there is something to measure. 🌹🚪📏

### Same round: the Huntress poller test still broke a ticket with a bad category

`workspace / Enterprise integration execution complete` went red on the same push (green on main),
with four failures in `ee/server/src/__tests__/integration/huntressEmulatorPoller.integration.test.ts`.
Both causes are this card's product behaviour, not a product defect:

* "advances the cursor only past successes" made one incident fail on purpose by configuring a
  category id that is in no `categories` row, so the mapped-org ticket insert broke on
  `tickets_tenant_category_id_foreign`. `createHuntressTicket` now prepares its board-owned fields
  with `policy: 'fallback'` (R6 — an incident never loses its ticket), so that category is dropped
  and the incident succeeds. No configured priority or category can fail an automated insert any
  more, which is the point of R6; the test now fails that one insert with a `BEFORE INSERT` trigger
  on the broken incident's title, the pattern `mcpAgentSeatAdmission.integration.test.ts` already
  uses in this lane, dropped in a `finally`.
* the other three failed in `resetBoth`: `delete from tickets` hit
  `ticket_audit_logs_ticket_fkey`, because the dropped category made the creator write the
  fall-back's activity entry (R6/D7). The reset and the `afterAll` sweep now clear
  `ticket_audit_logs` before the tickets, which any suite that creates automated tickets needs.

Verified with the lane's own runner configuration against a local disposable database:
`ee/server vitest --config vitest.integration.config.ts huntressEmulatorPoller` → 7/7.

The painters had been failing one gate by giving it a colour that does not exist; the garden now
mixes the missing colour itself, so the gate had to be shut by hand instead. 🎨🚪🐛
