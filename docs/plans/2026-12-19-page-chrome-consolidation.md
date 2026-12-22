# Page chrome consolidation

Ticket: alga-2026-0003661

Back navigation, page headers, save actions and breadcrumbs differ from screen to
screen. This series moves them into shared controls in `@alga-psa/ui`. The target
rules are in [Page chrome](../ui/design_guidelines.md#page-chrome), and the design
decisions behind each control are in the [leverage ledger](./leverage-ledger.md)
(`page-back-nav`, `page-header-row`, `form-save-actions`,
`header-breadcrumb-trail`).

## Series

| Card | Scope | Status |
|---|---|---|
| 1 | Lint rules, label check, baselines, guidelines, ledger | Merged (#4908) |
| 2 | Revise `BackNav`: it owns the arrow, takes `href` or `onBack` plus a `backTo` key, and drops `variant` and `size`. Migrate back navigation package by package, billing first. | In review |
| 3 | `PageHeader` with back slot, title, subtitle and actions; `ListPageHeading` becomes a caller. Migrate list pages, then detail pages. | Not started |
| 4 | `FormActions`, where `mode="create" \| "edit"` picks the label. Consolidate labels across the 10 locales. | Not started |
| 5 | Render the header breadcrumb through the shared `Breadcrumbs`. | Not started |

Every later card updates this table and lowers the baselines it affects:

```sh
npm run lint:ui-chrome:baseline
node tools/i18n/check-chrome-labels.cjs --write-baseline
```

## Starting totals

Recorded on 2026-12-19, when card 1 generated the baselines.

| Lint rule | Occurrences | Files |
|---|---|---|
| `ui-back-nav` | 64 | 51 |
| `ui-page-heading` | 182 | 172 |
| `ui-raw-button` | 646 | 302 |

The lint baseline lists 466 files; some appear under more than one rule.

| Label class (English, outside `common.json`) | Keys |
|---|---|
| "Save" | 78 |
| "Save changes" | 41 |
| "Saving…" or "Saving..." | 124 |
| "Cancel" | 203 |
| Starts with "Back" | 82 |
| Contains "←" | 13 |

The label baseline lists 45 namespaces. Three of the "←" keys are keyboard hints
(gantt, designer, meeting mode), not back labels.

## After card 2

| Measure | Start | After card 2 |
|---|---|---|
| `ui-back-nav` | 64 in 51 files | 13 in 11 files |
| Labels that start with "Back" | 82 | 37 |
| Labels that contain "←" | 13 | 7 |

The lint baseline lists 451 files and the label baseline 44 namespaces. The other
rules and label classes did not change.

The labels that remain are "Back" steps in wizards and dialogs, keyboard hints,
buttons that return inside one screen ("Back to grid", "Back to editing"), the
strings of the controls below, and nine keys that no code read before card 2.

### Back controls left, and why

| Control | Count | Why it stays |
|---|---|---|
| `ProfitabilityReport` "All Clients", "All Agreements" | 2 | They clear a drill-down filter inside a card. |
| `InputMappingEditor` | 1 | Not a back control: "←" is part of a tooltip on the auto-map button. |
| `Sidebar` "Back to Main" | 2 | The settings menu, which is navigation rather than page chrome. |
| `server/src/context/DrawerContext.tsx` | 1 | The icon in the drawer frame. |
| `FormBuilder` | 1 | The title bar of a full-screen editor; it shows the name of the parent record. Card 3. |
| `PaymentSuccessContent`, `PaymentUnavailable` | 2 | The main action at the end of a flow, outside the normal page frame. Card 3 decides. |
| Both forgot-password pages | 2 | Same. |
| `master_terms`, `privacy_policy` | 2 | Same. They are the last callers of `server/src/components/common/BackButton.tsx`. |
