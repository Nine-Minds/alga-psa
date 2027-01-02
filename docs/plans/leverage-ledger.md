# Leverage ledger

Tracking for cross-cutting leverage candidates (no single home) and decisions.
Inline markers are the per-site ledger; `grep -rn "LEVERAGE:"` is the count.

---

## tenant-query-facade — friction

- **What:** Tenant-scoped application queries still require each caller to
  re-create the same root predicate shape, usually through local
  `tenantScopedTable` wrappers over `createTenantScopedQuery`. The staged
  migration has made many files safer, but the app layer is still responsible
  for remembering which tables need tenant roots, which aliases qualify the
  predicate, and where joined tables need tenant equality.
- **Root cause (wrong layer):** `createTenantScopedQuery` brands a single query
  root, but most application code immediately unwraps it to a raw Knex builder.
  Tenant context and tenant SQL shape live next to each other in `@alga-psa/db`,
  but callers still have to combine them by convention.
- **Where:** Package-local wrappers and direct-root migrations across API
  services, server actions, jobs, workflow helpers, notifications, documents,
  billing, assets, projects, integrations, and EE services. The staged migration
  tracker in `/tmp/act-migration.md` records the breadth of the current cleanup.
- **Gate:** friction with high correctness cost. Frequency is saturated, the
  shape is stable, and the leverage is app-wide. Continuing only file-by-file
  cleanup preserves the wrong layer.
- **Axis-2 (how to land):** **staged-migration.** Add a full tenant query
  facade in `@alga-psa/db` with table metadata, tenant-aware joins, branded
  scoped queries, and explicit unscoped escape hatches. Migrate callers
  incrementally and add static guardrails after the facade is available.
- **Status:** extracting. Design approved in
  `docs/plans/2026-06-25-tenant-query-full-facade-design.md`.

---

## datatable-client-paging — friction

- **What:** Every client-side consumer of `@alga-psa/ui/components/DataTable` re-derives the
  same controlled paging state — `const [currentPage] = useState(1)` / `const [pageSize] =
  useState(10)` plus a `handlePageSizeChange` that sets size and resets the page to 1 — and threads
  all four (`currentPage` / `onPageChange` / `pageSize` / `onItemsPerPageChange`) back into the
  table.
- **Root cause (wrong layer):** `DataTable` is *half-controlled*. It keeps its own
  `{pageIndex, pageSize}` state and syncs from the controlled props via effects, and it renders the
  items-per-page selector but delegates the actual size change back to the parent
  (`onItemsPerPageChange`, with no internal `setPageSize`). So a consumer that just wants default
  client paging with a working size selector is forced to hold the state anyway.
- **Where (~13 sites, all marked):**
  - `packages/ui/src/components/DataTable.tsx` (engine root-cause marker)
  - `packages/jobs/src/components/monitoring/RecentJobsDataTable.tsx`
  - `server/src/app/client-portal/request-services/my-requests/MyRequestsTable.tsx`
  - `server/src/app/msp/service-requests/ServiceRequestsManagementPage.tsx` (no-op variant — dummy `currentPage={1}` / `onPageChange={() => {}}`)
  - `server/src/components/settings/general/{UserList,BoardsSettings,ChecklistTemplatesSettings,InteractionTypeSettings,InteractionStatusSettings}.tsx`
  - `server/src/components/settings/profile/ApiKeysSetup.tsx`
  - `server/src/components/settings/secrets/SecretsManagement.tsx`
  - `server/src/components/settings/security/{AdminApiKeysSetup,AdminWebhooksSetup}.tsx` (AdminWebhooksSetup has 2 instances — two components)
- **Variants worth noting (not separately marked):** some consumers opt out of the awkward API by
  hardcoding — `pageSize={999} // Show all users` (`UserRoleAssignment.tsx`), `pageSize={10}`
  (`TeamDetails.tsx`). The spread of strategies (thread state / no-op props / hardcode) is itself
  evidence the paging contract is unclear.
- **Gate:** frequency saturated (≫3, verbatim); cost low per site but correctness-adjacent (page
  reset on size change is easy to forget); stable (shape has stopped moving — identical across all
  sites); leverage high (one fix removes the block everywhere + clarifies the contract).
- **Axis-2 (how to land):** **promote-to-plan / staged-migration.** Wide blast radius across an
  exported UI primitive with ~13 callers. Candidate call-site-first shape: let `DataTable` own
  client paging by default (uncontrolled), exposing the items-per-page selector without requiring
  the parent to hold `pageSize`; keep the controlled props as an opt-in escape hatch for
  server-side paging. Migrate callers, then delete the boilerplate.
- **Status:** extracted (2026-12-28). `DataTable` keeps the page and its size unless `currentPage` is
  given, returns to page 1 when `resetPageKey` or the sort changes, and stays on a page that exists.
  Every marked site is migrated. `BoardsSettings` and the client tables in `AdminWebhooksSetup` still
  hold the page, because their table is unmounted while an editor or a log is open.

---

## datatable-paging-remount — friction

- **What:** `key={`${currentPage}-${pageSize}`}` on `<DataTable>` to remount the entire table and
  force paging to apply — a sharper symptom of the same half-controlled engine as
  [[datatable-client-paging]].
- **Where (2 sites, marked):** `UserList.tsx`, `RecentJobsDataTable.tsx`.
- **Gate:** friction (weighs heavy — direct evidence the layer is wrong); fixing the root cause
  above removes the need for the remount hack entirely.
- **Status:** extracting. Gone from the marked sites and from `ClientsList.tsx` (2026-12-28), together
  with `datatable-client-paging`. The same key, never marked, is still in `ClientsImportDialog.tsx`,
  `ContactsImportDialog.tsx`, `TicketImportDialog.tsx` and `ActivitiesDataTable.tsx`.

---

## datatable-filter-paging — pattern

- **What:** Tables with filters re-implement the same list-controller shape with no shared layer:
  filter state, a 300ms debounce on text search, "reset page to 1" on every filter/size/sort
  change, and either a client-side `filteredX` `useMemo` or a server fetch state machine.
- **Where:** no marked site is left. `packages/tickets/src/components/TicketingDashboard.tsx` was
  the largest one, added 2026-06-19 during the ticket-list redesign.
- **Lighter / partial instances (not marked — different/smaller shape):**
  - `ServiceRequestsManagementPage.tsx` (`showArchived` toggle → `visibleDefinitions`)
- **Full list:** the `ui-list-filter` entries in `eslint-plugin-custom-rules/ui-chrome-baseline.json`
  (95 controls in 62 files on 2026-12-26, 4 in 2 after the ticket list) and the audit under
  "List filters" in `docs/plans/2026-12-19-page-chrome-consolidation.md`, which also has the lists the rule cannot see.
- **Gate:** frequency strong; cost medium (debounce + page-reset coordination is easy to get
  subtly wrong); leverage high. Missing layer, not a wrong one → **extract** a `useListController`
  / `useFilteredTable` hook (filters + paging + sort + debounce + reset, client or server).
- **Axis-2 (how to land):** bounded-now to promote-to-plan — a hook is additive (callers migrate
  incrementally), but coordinating with the `datatable-client-paging` engine revision argues for a
  single plan.
- **Status:** extracted (2026-12-29). `useListController` with `ListFilterToolbar` is the layer. The
  settings lists, the entity lists and the ticket list use it. The filters of the documents page and
  the knowledge base stand in a side pane and wait for a decision
  (`docs/plans/2026-12-19-page-chrome-consolidation.md`, "Left out, and why").
- **One exception:** the ticket list takes only the toolbar half of the controller (`address: false`
  with `kept`). `TicketingDashboardContainer` keeps the page address and the loading, because they
  carry more than filters: the conditions of saved views and older links (`where`), a step in the
  browser's history for each board tab, the filters remembered for the user, and a first page that
  the server sends with the screen.

---

## filter-descriptor-table — pattern

- **What:** Within a single filtered list, each filter dimension's three facts — *is it active*,
  *its human label*, and *how to clear it* — got written once per consumer of that knowledge.
  `TicketingDashboard` had three copies: the toolbar control's `onValueChange`, the
  `activeFilterCount` memo, and the `activeFilterChips` memo, across ~12 dimensions (board, client,
  assignee, team, unassigned, status, response, priority, due, sla, category, tags).
- **Where:** `packages/tickets/src/components/TicketingDashboard.tsx`. No marker is left.
- **Gate:** frequency 3 copies × ~12 dimensions; cost medium (every new filter or chip must touch
  all three in sync — drift = a chip that doesn't clear, or a miscount); stability good (filter set
  is stable); leverage real but **local to one component** so far.
- **Shape:** one `ListFilter` per filter (`packages/ui/src/components/ListFilters.tsx`). The control,
  the count, the chips, the clear actions and Reset follow from it.
- **Status:** extracted (2026-12-29). The ticket list describes its filters in
  `packages/tickets/src/components/ticketListFilters.tsx`, each with a `read` and a `write` that
  tie it to `ITicketListFilters`.

---

## contract-line-preset-editor — duplicate (extracted 2026-10-10)

- **What:** `ContractDialog` and `AddContractLinesDialog` each held their own copy of preset
  loading, expansion, service-rate inputs, hourly settings and override building — the 26-line
  rate blur handler appeared four times, its 17-line change handler four times.
- **Extracted to:** `useContractLinePresetSelection` (state, handlers, `buildPresetOverrides`,
  `reset`) + `ContractLinePresetPicker` (list and the Fixed/Hourly/Usage editors), both in
  `packages/billing/src/components/billing-dashboard/contracts/`.
- **Drift repaired on the way in:** the Add dialog fetched every service of every preset just to
  count them; both now use the batched `getContractLinePresetServiceCounts`. `reset()` clears
  every override map, so rates can't leak into the next contract.
- **Status:** extracted.

---

## unsaved-navigation-guard — duplicate (extracted 2026-10-10)

- **What:** Four billing editors (`ContractDetail`, `Fixed/Hourly/UsageContractLinePresetServicesList`)
  hand-rolled the same `beforeunload` listener plus a capture-phase anchor-click interceptor with
  pending-href state.
- **Extracted to:** `packages/billing/src/hooks/useUnsavedNavigationGuard.ts`; each site keeps its
  own translated `ConfirmationDialog`.
- **Not `UnsavedChangesContext`:** its provider is absent from the billing tree and its semantics
  differ (router.push, untranslated dialog, different link-skip rules).
- **Status:** extracted.

---

## project-task-filter — duplicate (extracted 2026-10-10)

- **What:** `ProjectDetail` (phase list + all-project counts) and `TaskListView` each
  re-implemented search / priority / tag / agent / team filtering, and the two had already drifted:
  the list view silently ignored the task-type filter the board and counts applied.
- **Extracted to:** `packages/projects/src/lib/taskFilters.ts` (`matchesTaskFilters`,
  `filterTasks`), with unit tests; `TaskListView` gained a `selectedTaskTypeFilter` prop.
- **Status:** extracted.

---

## Notes

- `ApiKeysSetup.tsx` and `AdminApiKeysSetup.tsx` are near-duplicate components (profile vs admin
  API keys). Worth a separate `apikeys-setup-dup` candidate if it recurs / diverges — left
  unmarked this pass to keep the table-focused ledger clean.

---

## calendar-provider-service-triplicate — pattern

- **What:** `CalendarProviderService` is copied three times (`server/src/services/calendar`,
  `packages/integrations/src/services/calendar`, `ee/packages/calendar/src/lib/services/calendar`).
  Fixes (e.g. alga-2026-0002699, the `getProviders` vendor-config fan-out) must be applied 3x.
- **Missing layer:** one shared implementation. Blocked by the CE/EE packaging boundary and differing
  tenant semantics (server copy has `PROVIDER_TENANT_DISCOVERY`; integrations copy requires `tenant`).
- **Where:** `// LEVERAGE: pattern calendar-provider-service-triplicate` above `getProviders` in each copy.


## asset-identity-claims — friction

- **What:** UI, REST, and ingestion inserted assets before an optional claim. Legacy duplicates also left the tag namespace unoccupied. This allowed persistence callers to bypass identity arbitration and made reservation completion order differ between write paths.
- **Gate:** Multiple creation paths, high correctness cost, and stable tenant/tag ownership semantics. A shared identity preparation operation serves all concrete callers.
- **Execution:** Bounded repair within asset numbering. `prepareAssetIdentity` acquires or transfers a claim before insertion. Colocated foreign keys make the relationship mandatory. Exact legacy bindings and holding claims preserve physical tags until reviewed activation.
- **Rollout:** Identity enforcement follows the existing tenant activation operation. Before activation, N-1 writers can insert and edit assets without identity metadata; reads normalize their live physical tags. Activation locks the tenant policy, reconciles and adopts all assets, then closes the compatibility policy through a composite foreign key. New-code writes lock and read that policy before persistence. This keeps the release overlap compatible without an SQL bypass after activation.
- **Status:** Revised. Database and shared-service behavior is exercised on PostgreSQL and Citus; evidence lives under `docs/evidence/alga-2026-0003120-draft/`. This ledger entry is not an approved implementation plan.

## numbering-settings-allocation-lock — friction

- **What:** The settings mutation read the counter without the allocator's lock. An administrator could save a stale last-used value after a concurrent allocation, allowing a numeric value to recur under another client prefix.
- **Gate:** Settings and issuance share one persisted counter and one existing PostgreSQL advisory-lock protocol. A deterministic database race reproduced the counter rewind.
- **Execution:** Bounded repair of the shared settings action. Initialize with conflict-ignore, acquire the allocator's existing tenant/entity lock, then validate and save the current state. All numbered entity settings use the same protocol. No new counters or asset-specific modes were added.
- **Status:** Revised. The regression fails against the prior action and passes with the repair. PostgreSQL tests also verify concurrent first use, no-op settings saves, and independent ticket/asset counters.

## asset-fixture-identities — pattern

- **What:** Client and enterprise integration fixtures inserted assets without the normalized identity and ownership claim now required by the database.
- **Gate:** The same persisted identity contract broke multiple independent suites. Identity acquisition and insertion must be atomic, and fixtures must retain IDs referenced by their scenario data.
- **Execution:** Bounded CI repair. `server/test-utils/assetFixtures.ts` composes the production claim operation with single or batch inserts in the caller's transaction, opening a transaction when needed. Migrated the failing client and enterprise fixtures; tests that deliberately exercise invalid or legacy identities retain their direct writes.
- **Status:** Extracted. Existing database scenarios exercise real constraints rather than bypassing them.

---

## page-back-nav — friction

- **What:** Screens build their own back control from a button or link and an arrow: 64 controls in
  51 files, against 14 files that use `BackNav`. The look, the label and the arrow (icon, typed
  "←", none) differ from screen to screen.
- **Root cause (wrong layer):** `BackNav` has no icon and no callback mode. Callers must supply the
  arrow themselves, and `onBack` panels that go back without changing the route cannot use it.
  `server/src/components/common/BackButton.tsx` is a second back component to fold in.
- **Where:** the `ui-back-nav` entries in `eslint-plugin-custom-rules/ui-chrome-baseline.json` and the
  `back` and `arrow` counts in `tools/i18n/chrome-labels-baseline.json`. These record the sites
  instead of inline `// LEVERAGE:` markers.
- **Gate:** friction. Frequency is saturated, the rule is settled
  (`docs/ui/design_guidelines.md#page-chrome`), and a customer reported the drift.
- **Axis-2 (how to land):** **staged-migration.** Revise `BackNav` (owns the arrow, takes `href` or
  `onBack` plus a `backTo` key), then migrate package by package, billing first. The baselines stop
  new sites meanwhile.
- **Status:** landed in card 2. `BackNav` owns the arrow and the label. 13 controls in 11 files
  remain, each listed with its reason in `docs/plans/2026-12-19-page-chrome-consolidation.md`
  ("Back controls left, and why"). `BackButton.tsx` still serves the two legal pages. Card 3 made
  it an arrow-only button at the start of the title row, with the label as tooltip and accessible
  name; no caller changed its props.

---

## page-header-row — pattern

- **What:** Pages write their own `<h1>`, often inside a hand-built "title left, actions right" row:
  182 headings in 172 files, with dozens of class combinations.
- **Missing layer:** a `PageHeader` with back slot, title, subtitle and actions. `ListPageHeading` in
  `packages/ui/src/components/ListToolbar.tsx` already has the row shape but only 2 callers.
- **Where:** the `ui-page-heading` entries in `eslint-plugin-custom-rules/ui-chrome-baseline.json`,
  which record the sites instead of inline `// LEVERAGE:` markers.
- **Gate:** pattern. Frequency is saturated and the shape is stable.
- **Axis-2 (how to land):** **staged-migration.** Add `PageHeader`, make `ListPageHeading` a caller,
  then migrate list pages followed by detail pages.
- **Status:** landed in card 3 of `docs/plans/2026-12-19-page-chrome-consolidation.md`:
  `packages/ui/src/components/PageHeader.tsx`. 77 `<h1>` in 67 files remain, each with its reason in
  that plan. About 50 MSP screens whose title is an `<h2>` are still open. The `back` slot is the
  first item of the title row. Record headers that keep their own title take a `back` prop
  (`ContractHeader`, `OpportunityDetailView`) and place it the same way.

---

## form-save-actions — pattern

- **What:** Forms lay out their own Save and Cancel buttons and define their own labels. Outside
  `common.json`, the English locale holds 78 "Save", 41 "Save changes", 124 "Saving…" and 203
  "Cancel" values, in mixed case and with two spellings of the ellipsis.
- **Missing layer:** a `FormActions` control whose `mode="create" | "edit"` picks the label from
  `common.json`, fixes the button order and shows the pending state.
- **Where:** the `save`, `saveChanges`, `saving` and `cancel` counts in
  `tools/i18n/chrome-labels-baseline.json`, which record the sites instead of inline
  `// LEVERAGE:` markers.
- **Gate:** pattern. Frequency is saturated, and every copy is translated again in each locale.
- **Axis-2 (how to land):** **staged-migration.** Add `FormActions`, then move forms over and delete
  their label keys across the 10 locales.
- **Status:** landed in card 4 of `docs/plans/2026-12-19-page-chrome-consolidation.md`. 107 rows use
  `FormActions`. Outside `common.json` 1 "Save" is left (a column title), no "Save changes" or
  "Saving…", and 181 "Cancel".

---

## form-field-frame — pattern

- **What:** Every form draws its own label, required star, help and error message: 724 raw `<label>`
  in 184 files, 439 hand-coloured error texts in 278, 66 typed stars in 33, and 174 English labels
  that end in "*". An error stands under the field in 66 forms, in a box in 326 and only in a toast
  in 117.
- **Missing layer:** one frame around any control. `Input` takes `label`, `required` and `error`;
  selects, pickers, date fields, text areas and the editor have no frame in common. Nothing owns
  the section of a form in a dialog, the width that goes with it, or the summary after a failed save.
- **Where:** the `ui-raw-label`, `ui-error-text`, `ui-required-mark`, `ui-dialog-heading`,
  `ui-native-date` and `ui-editor-look` entries in
  `eslint-plugin-custom-rules/ui-chrome-baseline.json` and the `requiredStar` counts in
  `tools/i18n/chrome-labels-baseline.json`. They record the sites instead of inline
  `// LEVERAGE:` markers.
- **Gate:** pattern. Frequency is saturated and the shape is settled
  (`docs/ui/design_guidelines.md#dialogs-and-forms`).
- **What the shared pieces must do:**
  - The frame draws the star in the accent colour before the label, help behind an info icon, and
    the error under the field when the person leaves it.
  - A section has the two columns of `SettingsSection`, also in a dialog. A dialog with sections is
    1,024 px wide. The ordinary and the wide step have names; no dialog has a number.
  - The box after a failed save is pinned under the dialog's title, or under the heading row of a
    page. It is in view whatever the scroll position, links to each field, and goes with the last
    field that is put right. It reads the fields that are on the form at that moment.
  - The editor's text starts where the text of an `Input` starts, from inside `TextEditor`.
- **Axis-2 (how to land):** **staged-migration** over cards 2 to 4 of "Dialogs and forms" in
  `docs/plans/2026-12-19-page-chrome-consolidation.md`: the pieces first, then create and edit
  dialogs, then page and settings forms.
- **Status:** landed as `FormField`, `Form`, `FormSection`, `FormRow` and `Dialog width="sections"` in
  `packages/ui/src/components`, migration under way. Five dialogs use them; cards 3 and 4 move the
  rest. The counts are now 703 raw labels, 432 error texts, 63 typed stars and 160 texts that end in
  "*". A shared control finds its frame through `useFormFieldControl`, so a new one has to call it.
- **Watch:** `TextArea` and a labelled `CustomSelect` keep a 12 px gap underneath outside the frame.
  It can go when the last form has moved. `ContactGroupSelect` and `BillingProfilePicker` ask
  `useInForm` whether to draw the frame; that goes with it.

---

## dialog-footer-actions — pattern

- **What:** 351 dialog footers in 278 files place their own buttons. 38 more use
  `FormActions`. 160 pair Cancel with a named action, 96 with Save or Update, 40 hold only Close.
- **Missing layer:** `FormActions` owns the order and the labels, but it has no place for extra
  buttons away from Cancel. Nothing says what a dialog without anything to save looks like, so
  each one draws a Close button beside the X.
- **Where:** the `ui-dialog-footer` entries in
  `eslint-plugin-custom-rules/ui-chrome-baseline.json`.
- **Gate:** pattern. `form-save-actions` settled the row itself; this is its use in dialogs.
- **Axis-2 (how to land):** **staged-migration.** Card 2 adds the far-left place, cards 3 and 4 move
  the footers over. A button with a named action joins when it saves a record. Whether wizards and
  delete confirmations join is open, see the tracking document.
- **Status:** `extra` of `FormActions` is the far-left place; five dialogs moved, 346 footers are left.
  `children`, the old place before Cancel, goes when no screen uses it.

---

## header-breadcrumb-trail — friction

- **What:** `server/src/components/layout/Header.tsx` renders the breadcrumb trail by hand, while the
  shared `Breadcrumbs` component is unused there. Nav-group crumbs are plain text that looks like
  the links beside it.
- **Root cause (wrong layer):** a nav group with no page of its own reaches the header as `href: '#'`,
  so the header special-cases it as text instead of linking to the group's first page.
- **Where:** one site, the trail in `Header.tsx`. No baseline counts it, and this entry is the record
  instead of an inline `// LEVERAGE:` marker.
- **Gate:** friction. There is one site, but it frames every MSP screen and a customer reported it.
- **Axis-2 (how to land):** **staged-migration**, as the last step of the page-chrome series: resolve
  group links, then render the trail through `Breadcrumbs`.
- **Status:** landed in card 5 of `docs/plans/2026-12-19-page-chrome-consolidation.md`. The trail helper
  links each group to its first page in the user's product and edition, and `Header.tsx` renders the
  trail through `Breadcrumbs`. The open record is the last crumb. `PageHeader` hands its text title to
  the top bar, and other record pages call `useRecordCrumb`
  (`packages/ui/src/components/RecordCrumb.tsx`, which replaced the header's own page-leaf store). A
  crumb is plain text when a later crumb has the same target (operator review, 2026-12-22).

---

## ui-size-steps — friction

- **What:** Shared controls had fixed heights and paddings (`h-10`, `h-[38px]`, `p-6`), so buttons
  and fields differed by 2 to 4 px and screens overrode them one by one. Gaps between things were picked
  per screen.
- **Root cause (wrong layer):** there was no shared name for a size or a gap. A screen could only
  write a number, and changing the density meant editing every screen.
- **Where:** `packages/ui/src/lib/uiSizes.ts` (names), `server/src/app/globals.css` (values),
  `packages/ui/src/components/SettingsSection.tsx` (settings layout).
- **Gate:** friction. Frequency is saturated and the rules are settled
  (`docs/ui/design_guidelines.md#sizes-and-spacing`).
- **Decisions:**
  - Variables carry the `--ui-` prefix so they can't collide with the theme's `--color-*` or with
    names a third-party stylesheet uses.
  - One list of names feeds the Tailwind config and tailwind-merge. Without it, `cn` keeps both
    `h-control` and a caller's `h-8`.
  - Tailwind emits named values after numbered ones. In components that join classes as text the
    shared size therefore wins over a caller's number. Those joins stay as they are: moving them to
    `cn` would revive about 100 overrides that have no effect today.
  - Card and tile padding is one shorthand (`p-card`, `p-tile`), so a caller's `pt-0` still wins.
  - One set of values. A second, roomier set for pages not reworked yet was built and removed: it
    needed a list of pages, a prop on `Dialog` and an attribute on every shell part, and it kept
    two looks alive.
- **Axis-2 (how to land):** **staged-migration.** Shared controls and shells first, for every page
  at once, then each page's own gaps.
- **Status:** landed in card 1 of the UI tightening series with five screens. 25 settings screens
  and tabs followed, with `SettingsRow` as the one row for controls that stand beside each other, and
  the `ui-settings-group` ratchet stops new hand-made groups. The last
  card moved every other page and overlay, and `ui-page-spacing` and `ui-overlay-spacing` hold what is
  left. See "Visible mismatches left" in `docs/plans/2026-12-19-page-chrome-consolidation.md`.

## control-shapes — friction

- **What:** Screens gave shared controls a height or a padding in 820 places: square icon buttons,
  buttons in a sentence, buttons as rows, fields with an icon at the right end, high text areas,
  cards without padding, tall dialogs. In about 210 buttons the icon had a margin to keep it off the text.
- **Root cause (missing layer):** the controls had heights but no shapes. Each need came back as
  `h-8 w-8 p-0`, `h-auto p-0`, `pr-10`, `min-h-[120px]` or `p-0`.
- **Where:** `Button` (`icon`, `icon-xs`, `icon-bare`, `inline`, `row`, and the gap between icon and
  text), `Input` (`trailingAdornment`), `TextArea` (`minLines`), `CardContent` (`flush`), `Dialog`
  (`tall`), `Checkbox` (`help`), `CardColumns` (`wide`) in `packages/ui/src/components`.
- **Gate:** friction, saturated. The shapes are settled
  ([rule](../ui/design_guidelines.md#sizes-and-spacing)).
- **Decisions:**
  - A shape is a name for a use, not a size prop with a number. No screen can keep a size of its own.
  - `ui-control-size` has no baseline. A new need changes the shared control.
  - `CardHeader` now joins its classes with `cn`. [[ui-size-steps]] kept such joins as text, because
    `cn` would revive dead size overrides; lint has removed those.
- **Axis-2 (how to land):** all screens in one card, by codemod with a look at each case the codemod
  could not name.
- **Status:** landed. Open: about 450 raw buttons are cards, tabs, pills, calendar cells and menu entries.
  Each group wants a shared control of its own before `ui-raw-button` can lose its baseline.

---

## list-page-top — pattern

- **What:** About 90 list pages each built their own top: page margin, title, action buttons, filter
  row. The margin was 12, 24 or 36 px, about 35 lists had no title, and a few had two.
- **Root cause (wrong layer):** the ticket list had shared pieces (`ListToolbar.tsx`), but nothing
  owned the frame of a list page or where its buttons go. Each page answered that alone.
- **Where:** `packages/ui/src/components/ListToolbar.tsx` (`ListPage`, `ListPageHeading`,
  `ListPageActions`, `ListCardBody`, `ListToolbarSelectAll`),
  `packages/ui/src/components/PageHeaderActions.tsx`, `SectionPageEdge` in the area layouts.
- **Gate:** pattern. Frequency is saturated and the rules are settled
  (`docs/ui/design_guidelines.md#list-pages`).
- **Decisions:**
  - The pieces hold no filter logic. Which filters a list has and how they are named belongs to the
    List filters cards.
  - The lint rule finds list pages by `<ListPage>`, so there is no list of pages to keep.
  - `DataTable` is unchanged. A page puts select-all into its checkbox column's title.
- **Axis-2 (how to land):** **staged-migration**, one area per commit.
- **Status:** landed for all 90 lists. `ui-list-spacing` holds what is left at a ceiling: mostly
  dialogs and the inner panels of pages that are part dashboard.

---

## record-page-frame — pattern

- **What:** 44 pages show one record, and each built its own top and columns: six kinds of title row,
  names between 18 and 24 px, page margins of 0 to 32 px, and four pages
  had a column grid of their own. Only the ticket showed its name on scroll.
- **Root cause (wrong layer):** lists had a shared frame and records had none, though a record's first
  row is a list's heading row with another title.
- **Where:** `packages/ui/src/components/RecordPage.tsx`, `packages/ui/src/components/bento/BentoBoard.tsx`,
  `packages/ui/src/components/Breadcrumbs.tsx`.
- **Gate:** pattern. Frequency is saturated and the rules are settled
  (`docs/ui/design_guidelines.md#record-pages`).
- **Decisions:**
  - `RecordPage.tsx` holds no code of its own. It gives the list pieces the names a record page looks
    for, so the two heading rows cannot drift apart.
  - `BentoBoard` has one set of widths. The ticket's `breakpoints` prop is gone: no page picks where
    its columns start.
  - The ticket's floating title and its observer were removed, not shared: the top bar already names the
    record at every scroll position.
  - `ui-record-spacing` finds the pages by the pieces they render, so there is no list of pages.
- **Axis-2 (how to land):** **staged-migration**, the most used pages first.
- **Status:** landed for all 44 pages, listed in
  `docs/plans/2026-12-19-page-chrome-consolidation.md` ("Record pages").

---

## overlay-frame — friction

- **What:** `Dialog` and `Drawer` each had their own padding, title and close button. A drawer had no
  title bar, so 29 panels drew a heading by hand, and several pushed their first
  row aside for the close button.
- **Root cause (wrong layer):** the frame of an overlay was written twice, and the drawer's half stopped
  at the panel's edge.
- **Where:** `packages/ui/src/components/overlayFrame.ts`, read by `Dialog.tsx` and `Drawer.tsx`.
- **Gate:** friction. The rules are settled (`docs/ui/design_guidelines.md#dialogs-and-drawers`).
- **Decisions:**
  - A panel that learns its title only after loading renders `DrawerHeader`, which moves into the bar. No
    title is passed up through the drawer's open call.
  - The same panel on a page shows the same component as a plain heading row, so no `isInDrawer` branch
    is needed for the title.
  - A form that is a page and a drawer panel (`AssetForm`) draws its record row only on the page. In
    the drawer its back arrow would lead to the page already open behind it.
  - The classes stand in a `.ts` file, which Tailwind reads only when `server/tailwind.config.ts` names
    it. It was missing at first, and the close button stood in the wrong corner.
  - `GenericDialog` was a third frame, under 12 dialogs. It is deleted, not adapted: `Dialog`
    does all it did, dragging included.
  - `DialogFooter` and `DrawerFooter` share one class string for the pinned row. Until then only the
    `footer` prop pinned it, so about 80 dialogs with a `<form>` or steps drew a row by hand.
- **Axis-2 (how to land):** the frame at once for every overlay, then the gaps inside, area by area.
- **Status:** landed.

---

## public-page-frame — pattern

- **What:** Sign-in, accept, pay, quote, share, survey and legal pages each centred their own column, with
  their own page margin and width.
- **Root cause (missing layer):** the MSP app and the client portal have a shell that gives the page edge.
  A page outside both had none.
- **Where:** `packages/ui/src/components/PublicPage.tsx`, used in 30 files.
- **Gate:** pattern. The rules are settled (`docs/ui/design_guidelines.md`, "Public pages").
- **Decisions:**
  - A page picks a width by what it holds (`form`, `message`, `document`, `text`), not by a number.
  - `align="top"` is for a page longer than the window. All others stand in the middle.
  - `className` is for the ground behind the column only.
- **Axis-2 (how to land):** all public pages at once; they are few and small.
- **Status:** landed.

---

## settings-tabs-twice — pattern

- **What:** The settings tabs are listed twice: `settingsNavigationSections` in
  `server/src/config/menuConfig.ts` for the side menu, and `SETTINGS_TABS` in
  `server/src/components/settings/settingsTabsRegistry.ts` for the page.
- **Where:** those two files, each with an inline marker.
- **Gate:** pattern with two sites. The lists have drifted before: a tab of the Enterprise
  edition was on the page and not in the menu.
- **Axis-2 (how to land):** one list with the edition, tier and product of each tab, read by both.
- **Status:** open. The registry now also holds each tab's page title and subtitle.

---

## datatable-fit-no-flex-columns — friction

- **What:** `computeColumnFit` decided which columns stay from accidents: a column called `id`, a
  declared width, the position. Screens set a width only to keep a column on screen.
- **Where:** `packages/ui/src/components/dataTableColumnFit.ts`.
- **Status:** resolved 2026-12-29. Which columns stay is declared with `keep`
  ([rule](../ui/design_guidelines.md#tables-which-columns-stay)). What a column holds is declared with
  `kind` ([rule](../ui/design_guidelines.md#tables-column-widths)): the table measures the content
  once (`useColumnContentWidths`), keeps it inside the limits of the kind (`dataTableColumnKinds.ts`),
  gives spare room only to text and narrows text before it hides a column. The browser shares nothing
  any more (`table-layout: fixed`), and the card ends with the table (`useTableCard`,
  `styles/data-table.css`). The measured widths outlive a remount, so the tables of
  [[datatable-paging-remount]] keep theirs.
