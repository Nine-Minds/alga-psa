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
| 1 | Lint rules, label check, baselines, guidelines, ledger | In review |
| 2 | Revise `BackNav`: it owns the arrow, takes `href` or `onBack` plus a `backTo` key, and drops `variant` and `size`. Migrate back navigation package by package, billing first. | Not started |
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
