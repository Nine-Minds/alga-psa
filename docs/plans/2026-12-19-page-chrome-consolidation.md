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
| 3 | `PageHeader` with back slot, title, subtitle and actions; `ListPageHeading` becomes a caller. Migrate list pages, then detail pages. | In review |
| 4 | `FormActions`, where `mode="create" \| "edit"` picks the label. Consolidate labels across the 10 locales. | In review |
| 5 | Render the header breadcrumb through the shared `Breadcrumbs`. | In review |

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
| `FormBuilder` | 1 | The title bar of a full-screen editor; it shows the name of the parent record. |
| `PaymentSuccessContent`, `PaymentUnavailable` | 2 | The main action at the end of a flow, outside the normal page frame. |
| Both forgot-password pages | 2 | Same. |
| `master_terms`, `privacy_policy` | 2 | Same. They are the last callers of `server/src/components/common/BackButton.tsx`. |

## After card 3

| Measure | Start | After card 3 |
|---|---|---|
| `ui-page-heading` | 182 in 172 files | 77 in 67 files |

The lint baseline lists 361 files. The other rules and label classes did not change.

`PageHeader` has one title size and no icon slot. Besides back, title, subtitle and
actions it takes `badges`, for the status badge that detail screens show beside the
title.

### Page titles left, and why

| Titles | Count | Why they stay |
|---|---|---|
| Teams tab cards | 10 | Shown inside Microsoft Teams, outside the normal page frame. |
| Sign-in, session hand-off, email verification | 6 | No back control or actions; a different frame. |
| Public acceptance, quote, payment, card setup and survey pages; quick-call pop-ups | 9 | Same. |
| Error pages, not-found page, redirect notice | 4 | Same. |
| Print headers of reports | 5 | Styled by `print.css`, shown only on paper. |
| Client portal page titles and the portal top bar | 15 | The top bar already shows the page title, so these screens show two. The fix is to remove one, which changes the portal frame. |
| Record summary cards: `TicketDetails`, `TicketInfo`, `ProjectInfo`, `ContractHeader`, `ContactBentoLayout`, `AssetBentoLayout`, `AssetDetailDrawerClient`, `OpportunityDetailView`, `CredentialAuditScreen`, `PlatformUpdateDetail` | 10 | The title is tied to inline editing, tags or status chips and needs its own design. |
| Chat greeting, flow designer banner, onboarding wizard, licence purchase result and notice cards | 7 | Text inside a card or a wizard step rather than a page header. |
| Developer and example pages: `msp/test/*`, extension debug console, workflow form examples, `TaskInbox` | 9 | Not customer screens. |
| `master_terms`, `privacy_policy` | 2 | Legal documents. |

## After the back control change

Decided on 2026-12-22, after the first look at card 3 in the browser, and done in the
same pull request: a back button on its own row wastes height, and a full "Back to
Contacts" button beside a name crowds it. `BackNav` is now an arrow-only button at the
start of the title row. "Back to \<destination\>" is its tooltip and accessible name.
This replaces the first rule, "top-left, above the page title".

`PageHeader` moved its `back` slot into the title row, which covers its callers. Every
`BackNav` placed by hand was checked:

| Screens | Position of the arrow |
|---|---|
| Client, contact | Before the logo or avatar. In the client drawer "Open in new tab" keeps its row. |
| Contract, contract template, opportunity, quote, quote form, preset, authorization bundle | First in the title row. The template's badges moved beside its name. |
| Site audit | Moved to `PageHeader`: the client name is the title and the statuses are badges. |
| Export, migration job, webhook deliveries, QuickBooks wizard, RMM provider, provider credentials, Entra | First in the title row of the panel or card. |
| Portal: project, quote, appointment, knowledge base article, site audit, request | First in the title row. "Download PDF" of a quote moved into the same row. |
| Portal ticket | First in the row with the ticket number and dates, like the MSP ticket page. |
| Platform notice | First in the title row; the title now comes before the notice banner. |
| Appointment request, interaction and contact drawers; document opened from a notification | First in the title row of the drawer's content. |
| Ticket, project, timesheet, board editor, SLA policy, credentials, layout editors, equipment sheet | Already first in the row; only the look changed. |
| Ticket or task opened from a notification; `ListDetailLayout` on a narrow screen | At the left edge of the content, level with its first row. The content brings its own header. |
| Error and "not found" states | First in the row of the message. |

### Open for the burn-down card

About 50 MSP screens write their page title as an `<h2>`, which `ui-page-heading`
does not count. Card 3 moved one of them, the knowledge base article editor. The
burn-down card migrates the rest and widens the rule.

## After card 4

| Measure | Start | After card 4 |
|---|---|---|
| Labels that read "Save" | 78 | 1 |
| Labels that read "Save changes" | 41 | 0 |
| Labels that read "Saving…" or "Saving..." | 124 | 0 |
| Labels that read "Cancel" | 203 | 181 |
| `ui-raw-button` | 646 | 644 |

The label baseline lists 43 namespaces. 107 Save rows in 103 files use
`FormActions`. The other forms keep their own buttons and read the labels from
`common:actions.*`.

### Save labels left, and why

| Label | Why it stays |
|---|---|
| "Save" in `AccountingMappingBulkGrid` | A column title, not a button. |
| "Save" in in-place editors: comments, notes, ticket description and properties, contract line rows, project phases, credit settings, work item picker | They edit one value where it stands. The guidelines name this as the one exception to "Save changes". |
| "Create…", "Add…" and "Update…" with an object | They name the action. |
| "Save settings", "Save configuration", "Save template" and similar | They name what is saved. About 100 labels, in mixed case. |
| "Save changes *" on boards, tickets, contracts and contract line presets | The mark shows unsaved changes. The text comes from `common:actions.saveChanges`. |
| 181 "Cancel" labels | Their buttons are outside `FormActions`: confirmation dialogs, wizards and the forms above. |

### Forms left outside `FormActions`

| Forms | Why |
|---|---|
| `DraftInvoiceDetailsCard` | Cancel is also disabled when nothing changed. |
| Datto RMM and Tactical RMM settings, `PermissionsMatrix`, `KBArticleEditor`, team details | The row mixes in icons or other actions. |
| Boards, tickets, contract details, preset services | The "*" for unsaved changes. |
| Dialogs whose create label is "Create…" or "Add…" | `FormActions` has one create label, "Save". |

### Rows that still put Cancel on the right

Card 4 did not change the wording of these primary buttons, so their order is
unchanged too. The dialogs-and-forms cards move them.

| Row | Primary button |
|---|---|
| `VisibilityGroupsSettings` | "Save group" / "Create group" |
| `ContactBentoLayout` notes | "Save notes" |
| `UniFiCredentialsPanel` add key | "Save Configuration" / "Add key" |
| `AnswerMappingSection` rule form | "Save rule" |
| `ClientPortalDomainSettings` | "Save Domain" / "Update Domain" |
| `AddStatusColumnControls` | "Add Status" |

## After card 5

The lint and label baselines did not change: no lint rule or label class counts
breadcrumbs. The raw palette class ceiling for `Header.tsx` in
`themeContract.paletteBaseline.ts` went from 23 to 20. The MSP top bar renders its
trail through `Breadcrumbs`. The last crumb is the open page or record. Each crumb
before it is a link, unless a later crumb opens the same page or the install does not
have the page.

### Two crumbs that open the same list

Changed on 2026-12-22, after the operator's review of the ticket page. The first
version linked both "Tickets" and "All Tickets" to `/msp/tickets` and never named the
ticket. With the back arrow, that made three ways to one place. The trail now ends at the
record, "All Tickets" is the link to the list, and "Tickets" is plain text.

This narrows the first rule, "every crumb except the current page is a link". A group
whose first page is not in the rest of the trail is still a link: "Documents" on a
Knowledge Base article opens All Documents.

### Record pages that name their record

| Page | Label | How |
|---|---|---|
| Ticket, also a shared customer ticket | Number, "#TIC001047" | `useRecordCrumb` |
| Client, contact, project, opportunity | Name or title | `useRecordCrumb` |
| Contract, contract template | Name | `useRecordCrumb` |
| Quote, quote template | Number, or the template's title; "New quote" or "New quote template" until saved | `useRecordCrumb` |
| Knowledge base article, contact activity, report, workflow, workflow run, co-managed archive record | Name | `crumb` on `PageHeader` |
| Asset, license, site audit, service request, recurring ticket, ticket template, canned response, project template, extension | Name | `PageHeader` title, no change on the page |

Contracts and quotes open under `/msp/billing`. Their trail names the list too since the
follow-up below.

### Record pages without a label yet

Their trail still ends at the list, or at the page's heading where the menu names no page.

| Page | Component |
|---|---|
| Time sheet | `TimeSheetHeader` |
| Equipment sheet of a contact or user | `HolderEquipmentSheet` |
| Service request form builder | `ServiceRequestFormBuilderPage` |
| Platform update | `PlatformUpdateDetail` |
| Survey response, survey template form | `/msp/surveys/responses/[id]`, `/msp/surveys/settings/[templateId]/form` |
| Invoice, tax rate, contract line preset | Billing tabs |
| Invoice, quote and document layouts | `InvoiceTemplateEditor`, `QuoteDocumentTemplateEditor`, `DocumentTemplateEditor` |
| Records inside a settings page: boards, webhooks, migrations, exports, policies | Their settings components |

"Edit asset" and project staging show the page's title as the last crumb, not the
record's name.

### Trails left outside `Breadcrumbs`

| Trail | Why it stays |
|---|---|
| Documents folder path (`FolderBreadcrumb`) | Moves between folders inside one page. |
| Invoice designer hierarchy (`DesignerShell`) | Selects a layout element; it does not navigate. |
| Client portal top bar (`ClientPortalTopBar`) | The portal has its own frame. |

### Follow-up: billing, settings and inventory trails

The first version matched the menu on the path alone and knew only the main menu and the
settings list. Billing matched nothing, Teams and Ticketing read "Settings > General", and
Users had no "Settings" before it. The trail now reads the query string too and holds
every sidebar section under its area. The trails that `QuoteForm` and `RunStudioShell`
drew inside the page are gone; a run now reads Home > Workflows > Control Panel > run.

The open tab is the last crumb where the page keeps it in the address:

| Tab | Screens |
|---|---|
| Named | Settings: Security, Profile, Integrations, Ticketing, Notifications, Interactions, Projects, Opportunities, SLA, Time Entry, Billing, Imports & Exports. Billing: Invoicing, Quotes |
| Not named, a reload loses it | Settings: Email, Extensions. Billing: Client Contracts, Reports, Payments, the layout editors. Inventory: RMA |
| Not named, outside this follow-up | Client, asset, contract and project records, the Opportunities hub, Survey settings, the Workflow control panel, the Entra console, the old `/msp/settings/notifications` page |

### Pages the menu does not name

The trail of these pages is Home and the page's own heading, or "Dashboard" where the page
has no text heading:

- `/msp/account`, `/msp/add-ons`, `/msp/search`, `/msp/quote-approvals`,
  `/msp/quote-document-templates`, `/msp/call`, `/msp/chat`, `/msp/onboarding`,
  `/msp/share_document`, `/msp/platform-updates/[notificationId]`
- `/msp/surveys/analytics`, `/msp/surveys/responses`, `/msp/surveys/settings` and the
  pages below them. The menu names only `/msp/surveys/dashboard`.
- `/msp/co-management/` pages other than `export` and `sla`

Under Settings, Extensions and Inventory a page without an entry of its own shows the area
and its heading: Home > Settings > MCP Server.

### Narrow screens

The trail follows the width of the top bar, not of the screen. On the ticket page:

| Screen | Sidebar | Trail |
|---|---|---|
| 1440 px | Open | Home > Tickets > All Tickets > #TIC001047 |
| 1280 px | Open | Home > All Tickets > #TIC001047 |
| 390 px | Collapsed | Home > All Tickets > #TIC001047 |
| 390 px | Open | #TIC001047 |
