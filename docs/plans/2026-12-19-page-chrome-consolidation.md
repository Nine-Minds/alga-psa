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
| 8 | Sentence case, part 1: the written rule, `tools/i18n/sentence-case.cjs` with a CI check, and the most-used screens converted. | In review |
| 9 | Sentence case for billing, contracts, invoicing, quotes, inventory and client portal billing. | Implemented |
| 12 | Copy English labels into code fallbacks and supply missing values. | Implemented |
| 13 | Sentence case for the remaining screens and a strict check for labels and fallbacks. | Implemented |

Every later card updates this table, lowers the affected chrome baselines
and runs the sentence case check.

```sh
npm run lint:ui-chrome:baseline
node tools/i18n/check-chrome-labels.cjs --write-baseline
node tools/i18n/sentence-case.cjs --check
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
| Appointment request drawer; document opened from a notification | Before the title in the drawer's title bar. |
| Panels opened one from another in a drawer, such as interaction to contact | The drawer adds it to its title bar; the panel has none of its own. |
| Ticket, project, timesheet, board editor, SLA policy, credentials, layout editors, equipment sheet | Already first in the row; only the look changed. |
| Ticket or task opened from a notification | In the drawer's title bar, before the title the content brings (`DrawerBack`). |
| `ListDetailLayout` on a narrow screen | At the left edge of the content, level with its first row. The content brings its own header. |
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
version linked both "Tickets" and "All tickets" to `/msp/tickets` and never named the
ticket. With the back arrow, that made three ways to one place. The trail now ends at the
record, "All tickets" is the link to the list, and "Tickets" is plain text.

This narrows the first rule, "every crumb except the current page is a link". A group
whose first page is not in the rest of the trail is still a link: "Documents" on a
Knowledge Base article opens All Documents.

### Record pages that name their record

| Page | Label | How |
|---|---|---|
| Ticket, also a shared customer ticket | Number and title, "TIC001047 Printer is down" | `useRecordCrumb` |
| Client, contact, project, opportunity | Name or title | `useRecordCrumb` |
| Contract, contract template | Name | `useRecordCrumb` |
| Invoice | Number | `useRecordCrumb` |
| Quote, quote template | Number and title, or the template's title; "New quote" or "New quote template" until saved | `useRecordCrumb` |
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
| Tax rate, contract line preset | Billing tabs |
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
| 1440 px | Open | Home > Tickets > All tickets > TIC001047 and its title |
| 1280 px | Open | Home > Tickets > All tickets > TIC001047 and its title; the list names are cut first |
| 390 px | Collapsed | Home > All tickets > TIC001047 |
| 390 px | Open | TIC001047 |

## After card 8

The rule is in [Capitalisation](../ui/design_guidelines.md#capitalisation). Only
letter case changed: no wording, key or layout.

| Measure | Start | After card 8 | After card 12 |
|---|---|---|---|
| English values in title case | 6,948 in 51 namespaces | 5,255 in 42 namespaces | 1,449 in 20 namespaces |
| In-code defaults that differ from the English value | 416 | 385 | 7 |

CI checks each language and namespace separately, except for German, which
gets [human review](#german-labels-for-human-review). English also has a ceiling
for defaults.

### Namespaces converted

| Namespace | Title case before | Defaults after card 12 |
|---|---|---|
| `common` | 325 | 0 |
| `features/tickets` | 402 | 0 |
| `features/projects` | 372 | 0 |
| `msp/clients` | 330 | 0 |
| `msp/contacts` | 86 | 3 |
| `msp/core` | 84 | 0 |
| `msp/time-entry` | 64 | 0 |
| `msp/dashboard` | 24 | 0 |
| `projects` | 3 | 0 |

Card 12 aligned the defaults in these namespaces except for three developer
descriptions in `msp/contacts`.

Three more English values in `msp/settings:dashboardWelcome` quote the dashboard
heading. The Appearance help and both previews now match the default and branded
headings. The rest of Settings stays in part 2.

### Things part 2 should know

- Check references to menu labels when converting the remaining
  namespaces. Examples include "Billing → Accounting Exports" in
  `msp/integrations` and "Settings > Client Portal" in `msp/onboarding`.
- "Go to team settings" describes the destination. The tab is called "Teams"
  and its heading is "Team Management". The client and contact messages
  refer to the "General settings" heading by name.
- Ticket activity and live updates keep the existing "Unknown User" author
  value. The UI uses "Unknown user" when it needs a label for a missing name.
- `Windows` is on the list of names, so the tool misses "Maintenance Windows" in
  `msp/integrations`.
- 'Mark as Inactive' in `deletionValidation.ts` is a token that
  `DeleteEntityDialog` compares; the screen shows the translated text.
- Names saved as data keep their case: ticket and task statuses, interaction types,
  the "Main Office" location, CSV column headers, the "New Task" template name,
  the "No Status Specified" import column and the "Ad-hoc Entry" schedule title.

### Languages after review

The operator’s 2026-12-22 plan approval extended the English-only brief to
the same nine namespaces in every translation. The subsequent correction
reserved German for manual review. The eight other translations received
case changes.

The original `--locales` count compared each translation to the English at
`fa064f5b9c` across the whole tree. It included proper names, quoted references
and German nouns. The next two columns use the reviewed rules on the nine
namespaces above. The last column counts candidates across all other namespaces.
These still need review for names, saved values and local grammar.

| Language | Original matches | Before | After | Left for part 2 and why |
|---|---:|---:|---:|---|
| English | — | 1,690 | 0 | 5,255 outside scope |
| Afrikaans | 453 | 3 | 0 | 325 outside scope. Preserve the capital after an initial ’n. |
| Dutch | 711 | 51 | 0 | 589 outside scope. Check geographical adjectives. |
| French | 744 | 59 | 0 | 591 outside scope. Preserve spaced guillemets and place names. |
| Italian | 774 | 46 | 0 | 676 outside scope. Check abbreviations and keys. |
| Polish | 730 | 48 | 0 | 699 outside scope. Preserve polite forms of address, including “Twoim” and “Twoich”. |
| Portuguese | 1,186 | 209 | 0 | 975 outside scope. Check plan names and product references. |
| Spanish | 753 | 56 | 0 | 627 outside scope. Check named actions and keys. |
| Swedish | 605 | 6 | 0 | 476 outside scope. Keep label starts inside ”quotes”. |
| German | 3,655 | 11 for review | 11 for review | Manual review only. The English heuristic counts nouns. |

The 478 translated edits and 1,693 English edits change case only. Two English
values from the first pass were restored for the import column and the matching
contact role examples. The reviewed counts exclude exceptions, including the
following texts left for a person.

- French `features/tickets:dashboard.allMatchingSelected_one` contains “votre Les
  filtres”. This needs a wording decision. In `msp/clients:quickAddClient.websiteUrl`,
  “Web” may be a proper name.
- Polish `msp/clients:clientServiceOverlapMatrix.legendTitle` has “Matrixa”, which
  may be a name. `clientContractLineGuide.troubleshooting.issueReportingItem1`
  mentions the identifier `Contract_line_id`. Confirm the identifier before editing.
- Portuguese `common:pages.errors.teamsTabUnavailable` uses “Equipes” where other
  messages name Teams. In `msp/clients:clientContractLineGuide.scenarios`,
  `scenario1Title` and `scenario3Title` may use “Bucket” as a plan name.
- Italian `common:clients.validation.companySize.invalid` and
  `clients.validation.annualRevenue.invalid` use “Mln” in quoted input examples.
  Confirm the accepted abbreviation before changing those examples.

#### German labels for human review

German files are unchanged. Compare the terms in `tools/i18n/de/glossary.json`
in context. “zum Bearbeiten” and “Ohne Speichern verlassen” use nominalised
verbs and need no change.

| Keys | Text to review | Reason |
|---|---|---|
| `features/tickets:itil.impactOptions.two`, `urgencyOptions.two`, `impactLevels.2`, `urgencyLevels.2` under `itil` | Mittel-Hoch | The second adjective is lower case in the matrix axes. |
| The same four paths with `four` or `4` | Mittel-Niedrig | Same distinction between a label and an adjective. |
| `features/tickets:responseState.awaitingInternal` | Warten auf Intern | Check whether “Intern” names a status. |
| `msp/clients:clientsPage.selectedSingle` and `selectedPlural` | {{count}} Ausgewählt | The participle follows a count. |

#### Part 2 workflow

1. Record `--locales af,de,es,fr,it,nl,pl,pt,sv` before changing English. Run
   `node tools/i18n/sentence-case.cjs --report <language> <namespace>` for English
   and each non-German translation. Use whole namespaces.
2. Review phrases, calendar terms, keyboard keys, proper names and references
   in each language. Pin shared and local exceptions in `sentence-case-names.json`.
   Keep saved names, CSV samples, customer documents and uncertain labels intact.
   List uncertain keys and reasons. Review German separately with its glossary.
3. Run `--write <language> <namespace>` for each reviewed language. Check defaults
   and menu comparisons for English, update translated assertions, and compare
   keys, placeholders and case-folded text. Generate pseudo-locales from English.
4. Run `node scripts/validate-translations.cjs`, `node tools/i18n/audit-all.cjs`,
   `node scripts/find-missing-i18n-keys.cjs` and the i18n self-tests. Run the
   sentence case check with `--check` and record counts by language.

## After card 9

Billing screens now use “Create contract”, “Billing frequency” and “Line items”.
A reference to a control keeps its first capital, as in “Contract lines tab” or
“Save as template”. Merchant Console keeps both capitals.

### Values changed by namespace

The table counts case edits after reviewing names and references. All ten
namespaces have zero title-case findings in all nine languages. The last column
shows the remaining defaults after card 12 aligned all ten namespaces.

| Namespace | en | af | es | fr | it | nl | pl | pt | sv | Defaults after card 12 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `msp/contracts` | 460 | 1 | 4 | 4 | 12 | 10 | 8 | 41 | 0 | 0 |
| `msp/invoicing` | 307 | 4 | 14 | 7 | 7 | 7 | 11 | 20 | 4 | 0 |
| `msp/billing-settings` | 221 | 4 | 9 | 11 | 7 | 4 | 7 | 25 | 3 | 0 |
| `msp/contract-lines` | 190 | 0 | 3 | 4 | 4 | 7 | 2 | 26 | 0 | 0 |
| `msp/quotes` | 126 | 0 | 3 | 3 | 3 | 3 | 5 | 12 | 0 | 0 |
| `msp/billing` | 120 | 2 | 8 | 3 | 4 | 4 | 4 | 21 | 4 | 0 |
| `msp/service-catalog` | 94 | 0 | 1 | 0 | 3 | 4 | 1 | 13 | 0 | 0 |
| `features/billing` | 77 | 0 | 1 | 1 | 1 | 1 | 1 | 5 | 0 | 0 |
| `features/inventory` | 38 | 0 | 1 | 0 | 0 | 0 | 0 | 31 | 0 | 0 |
| `msp/credits` | 40 | 0 | 0 | 0 | 0 | 0 | 0 | 3 | 0 | 0 |
| Total | 1,673 | 11 | 44 | 33 | 41 | 40 | 39 | 197 | 11 | 0 |

### Whole-tree totals

The first column of counts records `--locales` at `2a67a91b6f`, before the
English pass. It counts matches to English title case. The baseline columns
count each language independently. Review excluded 80 English and 410
translated candidates from rewriting, including keyboard keys, examples,
named controls and saved text.

| Language | English matches before | Baseline before | Baseline after |
|---|---:|---:|---:|
| English | — | 5,255 | 3,502 |
| Afrikaans | 437 | 325 | 293 |
| Spanish | 681 | 627 | 527 |
| French | 609 | 591 | 499 |
| Italian | 712 | 676 | 586 |
| Dutch | 642 | 589 | 496 |
| Polish | 662 | 699 | 604 |
| Portuguese | 966 | 975 | 714 |
| Swedish | 527 | 476 | 413 |
| German | 2,829 | Manual review | Unchanged |

The new printed column header, saved copy suffix and default quote template
name keep their original case. The ghost usage and margin CSV section titles
follow their screens. Their column headers are unchanged. The stock units CSV
keeps its original English and Portuguese column headers even where the table
now uses sentence case. “Standard Quote Grouped” keeps the template name
stored in the layout metadata.

### German labels for human review

German files are unchanged. These are candidates after checking the German
glossary and excluding nouns, nominalised verbs and formal pronouns.

| Keys | Text to review | Reason |
|---|---|---|
| `msp/contracts:quickStart.steps.reviewCreate.title`, `msp/contracts:wizard.steps.reviewCreate` | Überprüfen & Erstellen | Check the second verb after the conjunction. |
| `msp/contracts:templateWizard.steps.reviewPublish` | Überprüfen & Veröffentlichen | Same coordinated verbs. |
| `msp/invoicing:purchaseOrder.labels.remaining` | PO Verbleibend | The participle follows the abbreviation. |
| `msp/billing-settings:clientTaxSettings.advanced.taxSourceOverride.effective.pendingExternal` | Ausstehend Extern | Check whether the second adjective names a separate status. |
| `msp/service-catalog:taxRateDetail.fields.isActive` | Ist Aktiv | The adjective follows the verb. |
| `msp/billing:payments.status.offline` | Getrennt (Offline) | Check whether the parenthesis names a status. |

### Wording for human review

- Portuguese uses “Husa.” in `msp/contracts:contractOverview.stats.estimatedMonthlyValue`.
- French uses “Algue PSA” in `msp/billing-settings:tax.source.options.internal.label`
  and `msp/invoicing:externalTax.reconciliationView.summary.internal`.
- Polish uses “Algi” and Swedish uses “Algas” in
  `msp/billing-settings:clientTaxSettings.advanced.taxSourceOverride.tooltip`.
  Confirm the intended product spelling with a native speaker.

### Namespaces left for part 2

| Namespace | Title case |
|---|---|
| `msp/integrations` | 654 |
| `msp/settings` | 567 |
| `msp/assets` | 254 |
| `msp/workflows` | 239 |
| `msp/email-providers` | 211 |
| `client-portal` | 193 |
| `msp/onboarding` | 183 |
| `metadata` | 133 |
| `msp/schedule` | 125 |
| `msp/admin` | 89 |
| `msp/profile` | 89 |
| `msp/service-requests` | 83 |
| `msp/account` | 81 |
| `msp/reports` | 63 |
| `features/documents` | 61 |
| `msp/extensions` | 57 |
| `msp/surveys` | 55 |
| `msp/licensing` | 54 |
| `msp/calendar` | 50 |
| `msp/user-activities` | 48 |
| `msp/knowledge-base` | 41 |
| `documents` | 34 |
| `msp/auth` | 34 |
| `features/appointments` | 31 |
| `msp/dispatch` | 21 |
| `msp/jobs` | 19 |
| `msp/chat` | 9 |
| `msp/opportunities` | 8 |
| `client-portal/service-requests` | 7 |
| `msp/credentials` | 5 |
| `msp/hour-blocks` | 2 |
| `msp/keyboard-shortcuts` | 2 |

Browser tab titles come from `metadata`, so a converted screen still has a
title-case tab name until part 2.

## After card 11

Settings now shows “Default time zone” and onboarding shows “Add new board”
and “Import standard categories”. Accounting mappings use “Add client mapping”
and “QuickBooks customer”. Setup instructions keep the labels users look for
in other products, including “Sales Tax Liability” and “APIs & Services”.

### Values changed by namespace

All twelve namespaces have zero title-case findings in all nine languages.
The counts below compare the locale values with `5c29c6abdf`. The final
column reflects card 12, which aligned all 85 defaults in these namespaces.

| Namespace | en | af | es | fr | it | nl | pl | pt | sv | Defaults after card 12 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `msp/integrations` | 376 | 6 | 33 | 41 | 36 | 39 | 44 | 44 | 0 | 0 |
| `msp/settings` | 508 | 5 | 26 | 26 | 38 | 23 | 27 | 60 | 9 | 0 |
| `msp/email-providers` | 170 | 0 | 8 | 2 | 3 | 5 | 0 | 4 | 0 | 0 |
| `msp/onboarding` | 148 | 0 | 5 | 4 | 5 | 5 | 4 | 24 | 0 | 0 |
| `msp/admin` | 63 | 1 | 1 | 2 | 3 | 1 | 4 | 4 | 0 | 0 |
| `msp/profile` | 83 | 0 | 0 | 0 | 1 | 0 | 0 | 6 | 0 | 0 |
| `msp/account` | 61 | 1 | 6 | 2 | 54 | 2 | 55 | 11 | 0 | 0 |
| `msp/extensions` | 56 | 1 | 0 | 0 | 1 | 1 | 1 | 2 | 1 | 0 |
| `msp/licensing` | 48 | 1 | 2 | 2 | 2 | 2 | 1 | 5 | 1 | 0 |
| `msp/auth` | 34 | 0 | 0 | 0 | 3 | 0 | 0 | 2 | 0 | 0 |
| `msp/jobs` | 17 | 0 | 1 | 0 | 0 | 0 | 0 | 3 | 0 | 0 |
| `msp/credentials` | 4 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Total | 1,568 | 15 | 82 | 79 | 146 | 78 | 136 | 165 | 11 | 0 |

### Whole-tree totals

“English matches before” counts shared findings from `--locales` before this
pass. Each baseline counts that language independently. Shared names and
units such as Outlook Calendar and French Mo also lowered counts outside
these twelve namespaces. No other locale files changed.

Of 2,043 English candidates, 476 kept their capitals. “Maintenance windows”
needed a separate edit because Windows is also a product. Microsoft Teams,
Level, Resend, Stripe Payments and AI Assistant keep their names. References
to our own controls use the first capital, as in “Click Sync companies”.
The marketplace and seat labels use ordinary sentence case.

| Language | English matches before | Baseline before | Baseline after |
|---|---:|---:|---:|
| English | — | 3,502 | 1,449 |
| Afrikaans | 404 | 293 | 34 |
| Spanish | 587 | 527 | 100 |
| French | 537 | 499 | 98 |
| Italian | 633 | 586 | 99 |
| Dutch | 552 | 496 | 98 |
| Polish | 585 | 604 | 73 |
| Portuguese | 716 | 714 | 211 |
| Swedish | 469 | 413 | 63 |
| German | 2,053 | Manual review | Unchanged |

### German labels for human review

German files are unchanged. After checking the German glossary, these
adjectives and participles merit review. Nouns and nominalised verbs keep
their capitals.

| Keys | Text to review | Reason |
|---|---|---|
| `msp/integrations` under `integrations.entra.settings.actions`, `reviewRemap` and `hideReviewRemap` | Prüfen / Neu zuordnen | Check whether “Neu” starts a separate command after the slash. |
| `msp/integrations` under `integrations.rmm`, NinjaOne sync toasts and the Tactical, Datto and Tanium success messages | Erstellt, Aktualisiert, Gelöscht, Installiert/Aktualisiert, Fehlgeschlagen | Check the participles after commas and the slash in the sync counts. |
| `msp/settings` under `ticketing.boards.itilInfo.priorityMatrix.urgencyHeaderLine1` and `msp/onboarding` under `ticketingConfigStep.itil.matrix.urgency` | Mittel-Hoch, Mittel-Niedrig | Check the second adjective in each urgency heading. |
| `msp/settings` under `ticketing.boards.itilInfo.priorityMatrix.impact` | Mittel-Hohe Auswirkung (2), Mittel-Niedrige Auswirkung (4) | Check the adjective following the hyphen. |

### Wording for human review

- Portuguese uses “Microsoft Entrada” for Microsoft Entra, “Nível” for Level,
  “Tânio” for Tanium and “Equipes” for Teams in `msp/integrations`. It also
  uses “Reenviar” for Resend in `msp/email-providers` and “X-Chave de
  Idempotência” in the header example in `msp/profile`.
- `integrations.providersWorkbench.title` in Spanish, French, Italian, Dutch,
  Polish and Portuguese still reads “Provider credentials”. English now
  refers to Google or Microsoft setup. The wording is unchanged in each pack.
- The examples “Finance Reviewer West”, “Acme Support” and “Client Onboarding
  Call” were treated as names. The standard onboarding categories, priority
  names, migration file names and CSV headers retain their spelling.

### Namespaces left for the final sentence-case card

| Namespace | English title case |
|---|---:|
| `msp/assets` | 253 |
| `msp/workflows` | 239 |
| `client-portal` | 192 |
| `metadata` | 133 |
| `msp/schedule` | 125 |
| `msp/service-requests` | 81 |
| `msp/reports` | 63 |
| `features/documents` | 61 |
| `msp/surveys` | 55 |
| `msp/user-activities` | 48 |
| `msp/calendar` | 44 |
| `msp/knowledge-base` | 41 |
| `documents` | 34 |
| `features/appointments` | 31 |
| `msp/dispatch` | 21 |
| `msp/chat` | 9 |
| `msp/opportunities` | 8 |
| `client-portal/service-requests` | 7 |
| `msp/hour-blocks` | 2 |
| `msp/keyboard-shortcuts` | 2 |

Browser tab titles from `metadata` stay in title case until the next card.
The purchase layouts already use `msp/licensing` for their titles, so they
follow the licensing labels.

## After card 12

The starting count was 376 defaults across 154 files. Of those, 364 had
different wording and 12 differed only in case. Another 27 calls left
the namespace unstated. Of these 403 findings, 340 were aligned automatically
and 52 by hand. The custom table page size also now uses the same label as
the four preset sizes. English title-case counts stayed at 1,449 in 20 namespaces.

Seven defaults await a wording decision, two in `msp/assets`, three in
`msp/contacts` and two in `msp/workflows`. All other ceilings are zero.
Four smart search calls still choose between ticket and project labels at
runtime. See [Label may be the wrong one](./2026-12-23-sentence-case-fallbacks.md) for each original text.

The hour block rate now gets the currency, the tax backfill gets its eligible
count and quote lines get their phase. Draft quotes use `quoteId` in all
languages. Tax rate creation, contacts CSV reading and task dismissal pass
the error message. Invoice preview supplies the missing template explanation.
Client tax settings also display the translated effective source.

## After card 13

“Manage Requests” now reads “Manage requests” and “Asset Tag” reads
“Asset tag”. The asset list opens with “Asset workspace”. Browser tabs
follow the same rule as page titles. The four English feature references
use “AI Assistant”. The greeting still says “Your favorite AI assistant”.

### Title case applied at render time

The schedule legend and entry popup now share the translated work item
labels. CSS and formatting helpers can bring title case back even when the
locale check passes. The following places outside card 13 still use
`capitalize` or capitalise each word in code. Review them on a later card,
keeping tenant names and exported data intact.

| Area | Places to review |
|---|---|
| Time entry | `SelectedWorkItem.tsx:32`, `time-sheet/utils.ts:211` (`formatWorkItemType`), `TimeSheetApproval.tsx:151,399` |
| Priorities and permissions | `PrioritySettings.tsx:246`, `PermissionsMatrix.tsx:73,575,648,741` |
| Clients | `ServiceCatalog.tsx:95`, `OverallInteractionsFeed.tsx:371`, `QuickAddInteraction.tsx:992` |
| Tickets | `TicketEmailNotifications.tsx:99`, `TicketDetails.tsx:4025,4055`, `TicketExternalLinksSection.tsx:85` |
| Inventory | `PoLandedCostDialog.tsx:232,237` |
| Projects | `TemplateTasksStep.tsx:602`, `projectTaskExportActions.ts:91` (export) |
| Billing | `TransformsWorkspace.tsx:1303`, `QuoteExternalSourceLine.tsx:13`, `quoteItemCadence.ts:116`, `QuoteDocumentTemplateEditor.tsx:355`, `documentBindingCatalog.ts:460` |
| Marketplace billing | `MarketplaceBillingIssueQueueTab.tsx:84`, `marketplace/operationsService.ts:165` |
| Email log and migration | `EmailLogsClient.tsx:216`, `MigrationRunPanel.tsx:115` |
| Account and profile settings | `AccountManagement.tsx:887`, `AiUsageSection.tsx:83`, `ConnectSsoClient.tsx:552` |
| Core chat context | `product-chat/context.tsx:50` (screen names in `msp/core`) |

### Values changed by namespace

These counts compare the locale files with `f8b324f490`. They include the
[six approved wording changes](./2026-12-23-sentence-case-fallbacks.md#held-for-the-operator-resolved-in-card-13)
in each language. All other changes to language packs are case only.
The generated `xx` and `yy` packs follow English.

| Namespace | en | af | es | fr | it | nl | pl | pt | sv | de |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `client-portal` | 190 | 0 | 4 | 1 | 5 | 1 | 0 | 13 | 0 | 0 |
| `client-portal/service-requests` | 7 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `common` | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `documents` | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `features/appointments` | 31 | 0 | 1 | 1 | 1 | 1 | 0 | 2 | 0 | 0 |
| `features/documents` | 61 | 0 | 0 | 0 | 0 | 0 | 0 | 2 | 0 | 0 |
| `metadata` | 133 | 0 | 0 | 0 | 2 | 0 | 0 | 10 | 0 | 0 |
| `msp/assets` | 249 | 2 | 20 | 17 | 10 | 14 | 6 | 30 | 2 | 2 |
| `msp/calendar` | 32 | 0 | 0 | 0 | 0 | 0 | 0 | 2 | 0 | 0 |
| `msp/chat` | 9 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `msp/contacts` | 2 | 2 | 2 | 2 | 2 | 2 | 2 | 2 | 2 | 2 |
| `msp/dispatch` | 21 | 0 | 0 | 0 | 0 | 0 | 0 | 4 | 0 | 0 |
| `msp/hour-blocks` | 2 | 0 | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 0 |
| `msp/keyboard-shortcuts` | 4 | 0 | 0 | 0 | 0 | 0 | 0 | 3 | 0 | 0 |
| `msp/knowledge-base` | 41 | 0 | 0 | 0 | 0 | 1 | 0 | 1 | 0 | 0 |
| `msp/opportunities` | 3 | 0 | 2 | 1 | 1 | 1 | 1 | 7 | 0 | 0 |
| `msp/reports` | 63 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `msp/schedule` | 105 | 0 | 1 | 1 | 4 | 2 | 2 | 8 | 0 | 0 |
| `msp/service-requests` | 72 | 0 | 11 | 11 | 11 | 11 | 1 | 13 | 0 | 0 |
| `msp/settings` | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `msp/surveys` | 49 | 0 | 2 | 2 | 2 | 2 | 2 | 10 | 0 | 0 |
| `msp/user-activities` | 48 | 0 | 0 | 0 | 0 | 0 | 0 | 7 | 0 | 0 |
| `msp/workflows` | 223 | 5 | 7 | 8 | 7 | 6 | 7 | 41 | 4 | 2 |
| **Total** | 1347 | 9 | 52 | 45 | 46 | 42 | 22 | 156 | 9 | 6 |

The check now requires zero findings in every namespace. It checks English
and eight translations, plus English code defaults, including calendar and
workflow components under `ee/packages`. The baseline has been removed.
The four claim and unclaim messages now include the error returned by the
action. The four shared smart search calls described in card 12 still choose
a namespace at runtime.

### Capitals kept

[The names list](../../tools/i18n/sentence-case-names.json) records the exact
keys and spellings for English and each translation.

| Where | Reason |
|---|---|
| `documents` under `labels.*` and `time.quantityHours` | The 34 English findings and their translations are printed on customer documents, including invoices, quotes, sales orders and packing slips. The screen namespace `features/documents` follows sentence case. |
| Document name | “Untitled Document” is saved as an editable name. Its placeholder matches the saved default. |
| Assets and service request examples | Dell Latitude, MacBook Air, Galaxy, Monterey, Windows Server, Ubuntu Server and NinjaOne Remote are product names. Customer Success is a sample department. |
| Calendar, schedule and appointments | Microsoft Outlook Calendar, Google Calendar, Teams, Graph, Application Access Policy and OnlineMeetings.ReadWrite.All refer to products, a policy or a permission. References to Providers, Settings, Calendar, Authorize, User hours, Service rules, Verify and Scheduling name controls or sections. |
| Client portal, assets, dispatch and opportunities | Settings, Documents, Technician dispatch, Create opportunity, Proposed, Mark lost and Opportunities name destinations, controls or a stage. Dana is a person. MSP Admin names a role. |
| Service requests and surveys | Answer mapping, Publish validation and Add tab name controls. The form builder and survey creation paths save the rating defaults as authored text. Both sets keep “Very Poor”, “Below Average”, “Above Average” and “Very Good”. The example rating list mirrors those values. |
| Workflows | JSON Schema names the standard. Ada Lovelace and the example roles are names. Delete and Backspace are keys. Workflow control panel, Form builder, Advanced, Try, Catch, Then, Else, Run, Transform and its listed actions, List, Quick ask, Settings and Insert field identify controls or steps. A new sentence follows the issues placeholder. |
| Other languages | Localised references retain the first word of the named control. Keyboard keys, units such as French “Go”, inflected names, Polish forms of address and Italian “Le” follow local usage. |

### Workflow names outside the locale files

The shared catalog now matches the English labels for the Data store group,
seven nodes and 18 actions. The designer recognises both the older English
defaults and the displayed labels when changing an action. It leaves custom
names alone. No saved workflow is rewritten.

The 147 action names below still appear in title case in search and action
lists. They have no `designer.actions` label in `msp/workflows`. The runtime
uses them as saved step names, so changing them requires tracking their old
defaults too. This card limits that change to actions with translated labels.
The files are under `shared/workflow/runtime/actions` and its
`businessOperations` directory.

| Source | Action names kept |
|---|---|
| `activities.ts` | Find Activity Group, Add to Activity Group, Remove from Activity Groups |
| `assets.ts` | Find Tickets for Asset |
| `clients.ts` | Find Client, Search Clients, Create Client, Edit Client, Archive Client, Delete Client, Duplicate Client, Add Tag to Client, Assign Client to Ticket, Add Note to Client, Add Interaction to Client |
| `contacts.ts` | Find Contact, Search Contacts, Create Contact, Edit Contact, Deactivate Contact, Delete Contact, Duplicate Contact, Add Tag to Contact, Assign Contact to Ticket, Add Note to Contact, Add Interaction to Contact, Add Contact to Client, Move Contact to Client |
| `crm.ts` | Create Activity Type, Update Activity Status, Create Quote, Add Quote Item, Create Quote from Template, Find Quotes, Submit Quote for Approval, Convert Quote, Tag CRM Activity, Create Activity Note, Find CRM Activities, Update CRM Activity, Schedule CRM Activity, Send Quote |
| `email.ts` | Send Email |
| `inventory.ts` | Get Inventory Availability, Find Inventory Units, Adjust Inventory Stock, Create Purchase Order Draft |
| `notifications.ts` | Send In-App Notification |
| `opportunities.ts` | Create Opportunity, Generate Opportunity Suggestions, Find Opportunities, Update Opportunity, Set Opportunity Next Action |
| `projects.ts` | Create Project Task, Find Project, Search Projects, Find Project Phase, Search Project Phases, Find Project Task, Search Project Tasks, Update Project, Update Project Phase, Update Project Task, Move Project Task, Assign Project Task, Duplicate Project Task, Delete Project Task, Delete Project Phase, Delete Project, Link Ticket to Project Task, Add Tag to Project, Add Tag to Project Task |
| `scheduling.ts` | Assign User (Schedule Entry), Create Schedule Entry, Find Schedule Entry, Search Schedule Entries, Reschedule Entry, Reassign Entry, Cancel Entry, Complete Entry |
| `tags.ts` | Add Tags, Remove Tags |
| `tickets.ts` | Create Ticket, Add Ticket Comment, Update Ticket Fields, Assign Ticket, Close Ticket, Link Ticket Entity, Find Ticket Linked Entities, Add Ticket Attachment, Find Ticket |
| `time.ts` | Create Time Entry, Summarize Time Entries, Find Time Billing Blockers, Validate Time Entries, Submit Time Sheet, Approve Time Sheet, Request Time Sheet Changes, Reverse Time Sheet Approval, Add Time Sheet Comment, Find or Create Time Sheet, Get Time Sheet, Find Time Sheets, Set Time Entry Approval Status, Request Time Entry Changes, Get Time Entry, Find Time Entries, Update Time Entry, Delete Time Entry |
| `registerEmailWorkflowActions.ts` | Parse Email Reply, Find Ticket by Reply Token, Find Ticket by Thread, Resolve Existing Ticket, Find Contact by Email, Resolve Ticket Defaults, Resolve Ticket Context, Create Ticket from Email, Create Ticket + Initial Comment, Create Comment from Email, Create Comment from Parsed Email, Process Email Attachment, Process Email Attachments (Batch), Convert HTML to Blocks, Create Human Task (Email Failure), Send Ticket Acknowledgement, Create Client from Email, Get Client by ID, Create or Find Contact, Save Email-Client Association |
| `registerTransformActions.ts` | Compose Text, Regex Match, Regex Extract, Regex Replace, Truncate Text, Concat Text, Replace Text, Split Text, Join Text, Lowercase Text, Uppercase Text, Trim Text, Coalesce Value, Build Object, Pick Fields, Rename Fields, Append Array, Build Array |

### German labels for human review

Only the six approved wording changes were translated. Review the following
capitalisation separately. German nouns and nominalised verbs keep capitals.

| Namespace and key | Text to review |
|---|---|
| `msp/assets:assetDashboardClient.filters.rmmManaged.managed` | RMM Verwaltet |
| `msp/assets:assetMetricsBanner.securityStatuses.missingPatches` | {{count}} Fehlende Patches |
| `msp/assets:assetMetricsBanner.openTickets.active` | [{{count}} Aktiv] |
| `msp/assets:securityPatchingPanel.patchStatus.missingPatches` | - {{count}} Kritisch OS Patches fehlen. |
| `msp/service-requests:editor.execution.itilImpact` and `itilUrgency`, options 2 and 4 | Mittel-Hoch and Mittel-Niedrig |
| `itilImpact`, options 1, 2, 4 and 5, and `itilUrgency`, option 4 | Check Kritische, Wichtige, Minimale, Keine and Geringfügige inside the parentheses. |
| `msp/schedule:availabilitySettings.exceptions.form.user.label` and `features/appointments:step1.ticketLabel` | Check Optional inside the parentheses. |
| `msp/workflows:schedules.dialog.fields.nonBusinessDaysOnly` | Confirm the compound noun in “Nur Nicht-Werktage”. |

### Wording for human review

Portuguese still refers to Tanium as “Tânio” in the asset vitals panel and
Teams as “Equipes” in the tab title. The portal sign-in link reads “Acesse o
portal entrar”. These translations need a wording review separate from casing.

## UI tightening

Follow-up series: controls and gaps in the MSP app are too large for the amount of
data on a screen. The rules and values are in
[Sizes and spacing](../ui/design_guidelines.md#sizes-and-spacing).

| Card | Scope | Status |
|---|---|---|
| 1 | Named sizes and spacing steps for the whole product, shared controls and both shells read them, and five screens reworked: ticket list, ticket page, client list, billing settings, Add client dialog | Implemented |
| Settings layout | General, Users, Teams, Language, Appearance, Client portal, Price books, Pricing policies, Time entry, Notifications, Email, Experimental features, and the page frame of every settings tab | Implemented |
| Settings layout A | Work management: Ticketing, Tags, SLA, Projects, Assets, Interactions, Opportunities | Implemented |
| Settings layout B | Data and integration: Secrets, Imports and exports, Integrations with Entra, Extensions, MCP server | Implemented |
| Settings layout C | Profile, account, Security and License in the MSP app; company settings, profile and account in the client portal | Implemented |
| Tables 1 | Which columns stay in a narrow table, and the hidden-columns notice in the header row | Implemented |
| Tables 2 | Column widths and how spare space is shared | Implemented |
| Record pages | One arrangement of the first row, sections and side column on nine record pages; the breadcrumb names every one of them | Implemented |
| Others | Every remaining page, dialog, wizard and drawer on the named steps; one frame for overlays; the 33 record pages left | Implemented. The calendars were left alone on purpose |

### Chosen values

- Spacing follows how closely two things belong together: 4 inside a pair, 8 from a row to
  what it heads, 12 between fields and between blocks.
- Controls are 34 px, on touch screens 40 px. The top bar is 55 px (operator, 2026-12-26,
  after 32 and 49 were tried in the app).
- One set of sizes for the MSP app, the client portal and the public pages (operator,
  2026-12-25). An earlier version had a second, roomier set and a list of pages that joined the
  tighter one; both are gone.
- When a screen's own size disagrees with the shared one, the shared one wins and the
  screen's override is deleted.
- Settings sections put the title and description at the left and the controls at the
  right, tables included. The heading stands above only when a table hides a column at the
  right in a 1440 px window, or for two panes side by side.
- Dropdowns, pickers, dates and number fields have one width in every settings group,
  `--ui-short-control-width` (operator, 2026-12-26). `SettingsSection` sets it. Cards B and C
  delete the width classes on such controls when they move a screen.
- A settings page has no card around all its groups. The title and the sentence of that card
  are the page title and subtitle (operator, 2026-12-26).
- The ticket title that appeared on scroll is gone (operator, 2026-12-30; before that it stood in
  the top row). The breadcrumb names the ticket at every scroll position, so nothing else has to.
- Client cards stand in `CardColumns`, 12, 24, 36 or 48 to a page. The other card grids take it
  in the list pages card.
- The side menus of the MSP app and the client portal have identical paddings (operator,
  2026-12-24). Both read `packages/ui/src/components/sideMenu.tsx`.
- A shared `Card` part has the same padding and title gap on every screen, and a screen
  cannot override them. This card removed five such overrides: the error and loading cards
  in `ClientDashboard`, the error card in `ClientDevicesPage`, and the tile headers in
  `AccountingIntegrationsSetup` and `TelephonyIntegrationSettings`.

### Visible mismatches left

| What | Where |
|---|---|
| The MSP schedule, the dispatch board and the portal's appointment calendar keep every measure they had, outer margins included | Operator, 2026-12-31: the 15 minute steps are on purpose. Dialogs opened from them have the shared frame |
| Small gaps with a number, 2 to 8 px, inside chips, badges, icon buttons and menu rows | Across the packages, counted by `ui-page-spacing` |
| The invoice designer and the workflow designer: palettes, canvas, inspector rows | They are tools with a grid of their own. Their outer bars and panels are moved |
| The workflow graph in focus mode keeps `calc(100vh - 17rem)`, never under 650 px | `WorkflowDesigner`. The graph is a drawing area inside a column that scrolls, with more of the form around it, so there is no rest of the page to fill |
| About 310 buttons set their own height, almost all of them 32 px or less, or `h-auto` | Across the packages. About 100 are the 32 px icon button of a table row or a card heading, which has no field beside it. The 32 px ones in a row of controls now take the step |
| 300 to 400 shared controls and cards set their own padding | Across the packages |
| About 100 sizes set by a screen have no effect, before and after this card | `Input`, `TextArea`, `Card` parts, `TreeSelect`, `CustomTabs`: the shared class wins |
| Raw `<button>` elements don't read the variables | The `ui-raw-button` entries in the chrome baseline |
| Loading placeholders of 36 to 40 px stand in for 34 px fields | `h-9` and `h-10` skeletons in the screens |
| Card grids with holes under short cards | Every grid of cards but the client list. In Firefox the client list too |
| Documents still offers 9, 18, 27 or 36 cards to a page | `Documents` |
| Own control sizes | Extension iframes |

### Record pages

The rules are in [Record pages](../ui/design_guidelines.md#record-pages). Arrangement "name in the
row" was chosen by the operator on 2026-12-30 among three built on the real pages.

44 pages show one record. Two followed the rules before (the ticket and the shared customer ticket),
nine moved with the record pages card and 33 with the last card.

| Moved | What changed beside the first row and the gaps |
|---|---|
| Client | "Edit details" is the last button; the timeline is the side column |
| Contact, and its quick view | Name and buttons left the first tile; three `p-6` wrappers gone |
| Contract | Figures, description and PO notice in one box under the row; tabs on the page |
| Project, shared project | Seven buttons fold; the bar of billed hours stays under the row |
| Asset | Grey band gone; the "Actions" menu became buttons of the row; two columns at 1440 px where there were three |
| Invoice panel | Gaps only: it is a panel beside a list and has no first row |
| Quote | The total stands once, in the side column |
| Quote template | No list heading above it, no box around the form, its own name as heading |

The 33 of the last card have `RecordHeading` as their first row, with the back control, the state and
the buttons in it:

| Area | Pages |
|---|---|
| MSP | Contact activity, project staging, project template, asset edit, site audit, license, knowledge base article, ticket template, recurring ticket, canned response, service request definition, workflow run, contract template, contract line preset, quote layout, invoice layout, document layout, opportunity, equipment sheet, service request form builder, time sheet, workflow editor, platform update |
| Client portal | Ticket, project, quote, appointment request, service request form, my request, knowledge base article |
| In the frame of their area, which has the same row | Quote awaiting approval (opens the quote page), portal audit report (report frame), survey template form (a dialog on the surveys page, so it has no back control) |

Not counted: extension pages, records inside settings, report views, the portal's invoice dialog.

### After the last card

The inside of the record pages was as roomy as the quote editor in these: quote detail, contract
template, contract, asset, service request form builder, project template, project staging,
workflow run, the portal's knowledge base article and appointment request. All ten are moved. One cause
was shared: the text area had a margin of its own, which doubled the gap under every notes or
description field. It is gone.

| Rule | Counts classes in | At the start of the card | Now |
|---|---|---|---|
| `ui-page-spacing` (new) | Every file without a rule of its own | 15,885 in 1,206 files | 5,950 in 834 files |
| `ui-overlay-spacing` (new) | Dialogs, wizards, drawers | 4,083 in 329 files | 1,015 in 171 files |
| `ui-list-spacing` | List pages | 950 in 76 files | 393 in 66 files |
| `ui-record-spacing` | Record pages; 25 more files count here now | 53 in 5 files | 448 in 30 files |

What is left is 8 px or less for the most part, inside one control or chip.

**Moved and left, by group.** Classes with a number, before the card and now. "Moved" is the difference.
A file belongs to a group by its folder, so the borders between groups are approximate; the totals are
exact and include the settings screens, which have a rule of their own.

| Group | On pages: before | Moved | Left | In dialogs and drawers: before | Moved | Left |
|---|---|---|---|---|---|---|
| Dashboards and home | 2,090 | 1,383 | 707 in 105 files | 278 | 191 | 87 |
| Schedule and calendars | 368 | 152 | 216 in 25 files | 136 | 126 | 10 |
| Time entry | 410 | 244 | 166 in 22 files | 10 | 10 | 0 |
| Billing | 3,921 | 2,641 | 1,280 in 186 files | 780 | 645 | 135 |
| Documents and knowledge base | 567 | 287 | 280 in 36 files | 81 | 57 | 24 |
| Workflows | 1,419 | 798 | 621 in 56 files | 268 | 204 | 64 |
| Client portal | 1,353 | 913 | 440 in 64 files | 49 | 40 | 9 |
| Public pages | 470 | 373 | 97 in 22 files | 17 | 13 | 4 |
| Tickets, clients, projects, assets, inventory, marketing, credentials | 4,137 | 2,343 | 1,794 in 210 files | 1,757 | 1,215 | 542 |
| Everything else, settings included | 3,016 | 981 | 2,035 in 236 files | 707 | 567 | 140 |
| **Total** | **17,751** | **10,115** | **7,636 in 962 files** | **4,083** | **3,068** | **1,015 in 171 files** |

What stays in each group, beside the small gaps inside a control:

| Group | Left on purpose |
|---|---|
| Schedule and calendars | The MSP schedule, the dispatch board and the portal's appointment calendar, whole |
| Billing | Palettes and canvas of the invoice designer; the simulator's charge panel is docked, not a drawer |
| Documents and knowledge base | The viewer of a picture, video or PDF has no frame |
| Workflows | Palette, canvas and inspector rows of the designer, and its full-screen view |
| Dialogs, all groups | Labels, required marks, sections and button wording: only the gaps moved |
| Everything else | Extensions, which the card excluded |

**Dialogs with a frame of their own.** `GenericDialog`, a second dialog component under 12 dialogs of
roles, business hours and tax settings, is deleted; they use `Dialog`. About 80 dialogs drew their own
row of buttons and now use the shared pinned row. Eight windows drawn by hand moved to `Dialog`: the
NinjaOne disconnect question, the status icon picker, the extension details, three schema windows of the
workflow designer, the full-size document view and the community edition's reduce licences window. The windows that stay are listed in the
[guidelines](../ui/design_guidelines.md#dialogs-and-drawers).

**Full heights.** These took a guessed number of pixels off the window height:

| View | Its height now |
|---|---|
| Folder view of `Documents`, invoice layout designer | Measured by `useFitToAvailableHeight`, which the document and quote layout designers used already. It moved to `@alga-psa/ui/hooks` and now also grows on a page frame that is as tall as the window |
| Task list of a project | Grows with flex |
| Palette and side panel of the workflow designer | Already set with their measured position. The guessed classes had no effect |
| Preview column of the service request editor, columns of the portal's project board | The window less the named measures: top bar, page top, page edge |
| `KanbanBoardSkeleton` | As tall as its cards |

`ProviderSetupWizardDialog` has no `WizardProgress`: its first step is the choice of the mail provider and
its second the form of that provider, so there are no steps to name. It uses the shared dialog frame.
`BillingSetupWizard` has no `WizardProgress` either: it is a dialog with a single step, on the shared dialog frame.

### Settings screens and tabs

91 screens and tabs, all moved. Security (10 tabs) and License moved in card C and are not
in the 91.

| Area | Screens and tabs | Moved | Card |
|---|---|---|---|
| Billing: general, cost rates, numbering, payments | 4 | 4 | 1 |
| Billing: price books, pricing policies | 2 | 2 | Settings layout |
| General, Users, Teams, Language, Appearance, Client portal | 6 | 6 | Settings layout |
| Time entry: time period settings, time periods | 2 | 2 | Settings layout |
| Notifications: settings, email templates, email branding, email categories, telemetry, internal categories | 6 | 6 | Settings layout |
| Notifications, second copy at `/msp/settings/notifications` | 5 | 5 | Settings layout |
| Email: inbound, outbound, quarantine queue | 3 | 3 | Settings layout |
| Experimental features | 1 | 1 | Settings layout |
| Ticketing 7, Tags 1, SLA 5, Projects 4, Assets 1, Interactions 2, Opportunities 4 | 24 | 24 | A |
| Secrets 1, Imports and exports 2, Extensions 5, MCP server 1 | 9 | 9 | B |
| Integrations 10, Entra 1 | 11 | 11 | B2 |
| MSP profile 8, MSP account 1, portal company settings 4, portal profile 4, portal account 1 | 18 | 18 | C |

The heading stands above the content on Price books, Pricing policies, Email branding and
the quarantine queue. The lists on Users and Teams stand on the page without a card, because
the title of their card became the page title.

In card C the heading stands above on Keyboard shortcuts (two panes), the lists in Policies,
Service principals, the API keys of all users, and User management in the client portal.
Their tables hide a column at the right in a 1440 px window. Pages of the MSP main menu use
`SettingsPageFrame edge="bottom"` and pages of the client portal `edge="shell"`, because the
shell already gives the rest of the page edge. The co-managed customer shell gave none, so it
now gives the same edge as the other MSP shells, to all its pages. `/msp/add-ons` shows the
groups of Account management and has the same frame; it is not one of the counted screens.
Left out of card C:

- the calendar connections group on the Calendar tab of the profile, which is the Integrations
  screen. It moved in card B2
- the co-managed seat pool tile on Account management, shared with the co-managed screens

#### Card A: work management

Page titles. The menu, the breadcrumb and the browser tab keep their short names. A sentence
under each title says what the page is for (operator, 2026-12-26).

| Page | Title before | Title now | Sentence |
|---|---|---|---|
| Ticketing | Admin settings, with "Ticket settings" under it | Ticket settings | New |
| Tags | Tags | Tag settings | Moved from the screen |
| SLA | SLA settings | SLA settings | Unchanged |
| Projects | Projects, with "Project settings" under it | Project settings | New |
| Assets | Assets | Asset settings | New |
| Interactions | Interactions, with "Interaction settings" under it | Interaction settings | New |
| Opportunities | Opportunities | Opportunity settings | New |

What each of the 24 became:

| Screen or tab | Groups | Table |
|---|---|---|
| Ticketing: Display | Default reply visibility, response state tracking, ticket display preferences (with list columns and tags); one Save | |
| Ticketing: Ticket numbering | Number format | |
| Ticketing: Boards | Boards | 7 columns, heading above |
| Ticketing: Priorities | Priorities | At the right |
| Ticketing: Categories | Categories | At the right |
| Ticketing: Checklist templates | Checklist templates | 6 columns, at the right |
| Ticketing: External systems | Two groups | At the right |
| Tags | Display on chips, with a part each for contacts and clients | |
| SLA: Policies | SLA policies | At the right |
| SLA: Business hours | Business hours | At the right |
| SLA: Pause rules | Two groups | |
| SLA: Escalation | Escalation managers | 4 columns, at the right |
| SLA: Dashboard | Not a setting: tiles and charts on the shared gaps | |
| Projects: Project numbering | Number format | |
| Projects: Project statuses | Project statuses | At the right |
| Projects: Task statuses | Task statuses | A list to drag, no table |
| Projects: Task priorities | Priorities | At the right |
| Assets | Types, statuses, numbering, client prefixes, tag audit, checkout, remote access links | 4 tables, at the right |
| Interactions: Types | Interaction types | At the right |
| Interactions: Statuses | Interaction statuses | 5 columns, at the right |
| Opportunities: Stages and steps | Stages and steps, follow-up reminders | |
| Opportunities: Suggestions | Suggestion sources | |
| Opportunities: Numbering | Number format | |
| Opportunities: Email drafting | Email drafting | |

Boards is the only list with its heading above: at the right two of its seven columns hide.
The counts come from `computeColumnFit` at 790 and 1124 px, with English and German titles,
not from a browser. Columns that had no `minWidth` now have one.

Left as it was: the inside of the board editor. It no longer stands in a card. The SLA policy
form and the schedule details followed later, see [Settings leftovers](#settings-leftovers).

`NumberingSettings` draws its own group. A caller that is a group itself passes `fieldsOnly`:
Billing numbering and the asset numbering group.

Card B: the heading stands above the content on Saved connections (6 columns), Exports (7) and
Allowed download hosts (5). In a 1440 window they do not fit at the right in every language. The
lists of Secrets and Extensions stand on the page without a card. The page of one import and of
one export has one title now; its panels are as they were.

#### Card B2: integrations

| Where | Title before | Title now |
|---|---|---|
| Integrations, page | Integrations, with the tab name in a grey box under it | Integration settings, with the sentence of the open tab |
| Menu, breadcrumb, browser tab | Integrations | Integrations |
| Entra setup | Integrations, then Set up Microsoft Entra | Set up Microsoft Entra |
| Entra console | Integrations, then Microsoft Entra | Microsoft Entra |

A tab with a choice of providers opens on a list with no provider open (operator, 2026-12-27).
`ProviderList` draws it: one row per provider, or two cards on the Providers tab. `ProviderHeader`
above an opened provider says its name and state, so its first group is called Overview or
Connection and not the name again.

What each of the 11 became:

| Screen or tab | Groups | Heading above |
|---|---|---|
| Accounting | List of five, then the groups of the provider | Mapping groups, onboarding wizard |
| RMM | List, then the groups of the provider | Tactical 6 columns, Xcitium 5, NinjaOne 7, Huntress 7, Tanium 6, Level 6, Datto 6, UniFi 5 and 7. Action1 has 4 and stands at the right |
| IT documentation | Hudu: connection, and one group per manager | |
| Communication | Teams, 3CX, Yeastar, Zoom Phone, Teams Phone | Teams audit log 6, Teams delivery log 6 |
| Calendar | The two ways to add one, and one group per calendar | |
| Identity | Microsoft Entra, with its state and a link to its page | |
| Sales and quoting | Salesbuildr: connection, mapping, sync | |
| Providers | Google, Microsoft | |
| Payments | Stripe, with the customer import | |
| Marketplace | Totals, and one group per connection | Inspection, 7 columns |
| Entra | Setup: one group per step. Console: one or more per tab | Tenant mapping 9, history 7, clients 5, review queue |

The column counts were judged from the widths in the code, not measured in a browser.
The Calendar tab of the profile shows the same groups as Integrations: Calendar.

Left as they were: the inbound email screen, single sign-on, tax import and CSV export panels,
the call log of a phone provider, and all dialogs.

Smaller follow-ups:

- Fold `/msp/settings/notifications` into the Notifications tab. They show the same components.
- Use one way of saving per screen. Billing general and Client portal save some groups on
  change and others with a button.
- Derive the settings menu and the tab registry from one list
  (`settings-tabs-twice` in the [ledger](leverage-ledger.md)).

### Settings leftovers

Ticket alga-2026-0003661. After the settings layout, `custom-rules/ui-settings-group` still counted
226 hand-made headings and groups without a description. Four areas are done: email, billing and
tax, import and export, SLA and license. What is kept in them, and why, is listed below. The rest is
a card of its own, described at the end.

| Rule | Before | Now | Left in the four areas |
|---|---|---|---|
| `ui-settings-group` | 226 in 79 files | 99 in 43 files | 5, all inside dialogs or side panels |
| `ui-settings-spacing` (new) | 916 | 863 in 94 files | 25 in 13 files |

`ui-settings-spacing` counts margins, paddings, gaps and control heights with a number inside a
`SettingsSection`. It cannot be read as progress between the two columns alone: a card that becomes
a group is counted for the first time.

**The check sees only what is written inside the `SettingsSection` element of the same file.** A child
component, a render helper and a list of table columns are drawn in the group too, but not counted. So
"25 in 13 files" is the count of visible places. In the four areas the hidden ones were read by hand;
in the remaining areas somebody has to do the same.

The group places its save row: `FormActions` inside a `SettingsSection`, or directly in
`SettingsSections`, starts at the left by CSS, so no settings screen passes `justify-start`.
Six rows that stand in no group keep it: `CoManagedPolicyEditors`, `CoManagedProjectTaskEditor`,
`CoManagedSlaPolicyPanel`, `BillingProfileContacts` and two in `ClientPrepaidBalanceAlertSettings`.
`TicketNumberingSettings` has it too, but no screen draws that file. The row of a dialog stays at the
right. On SLA, Pause rules and Escalation the save row moved left.

What each screen became, and what a user sees:

| Screen | Now | Visible change |
|---|---|---|
| Email: add a provider | One `ProviderList` | Three rows instead of three coloured cards, no feature bullets |
| Email: Microsoft, Gmail and IMAP forms, both editions | Four, four and three groups | Switch before its label; "Sign in with Microsoft" at the left; IMAP port and TLS under each other |
| Email: inbound, rules, defaults | Groups with descriptions | Shared empty states; names of rules and defaults are plain row text; at 390 px the state and the menu of a mailbox stand under its name |
| Email: outbound | Diagnostics has a description | DNS status is a shared badge, the hint about the zone a shared notice, values have the height of a field |
| Tax source, default tax rate | One group each | No info icon, its text is in the description. "Save settings" and "Save default" read "Save changes", at the left |
| Tax regions, tax rate detail | Groups; facts one per line | "New tax region" under the table; the rates of a region are a `DataTable` with "Add rate" at the left under it: in a narrow window it hides columns behind "+3" instead of scrolling. Both tables have no word over their row menus |
| Tax components, brackets, holidays | Parts | No info icon, its text is the help text. "Add" under the table; the preview is a part without a tint |
| Cost rates | As before | The empty text is a plain line without a dashed box |
| Payment terms, credit | As before | Fields and rows of the parts use the named steps |
| Payments | Groups; the community notice is a shared empty state | Switches at the left, no coloured icon tiles, shared empty state |
| Exports, migrations | As before | "No exports yet" and "No migrations yet" are the shared empty state, without a dashed box |
| Export detail | Seven groups | New title "About this export"; record counts in two columns |
| Migration job | Steps, the open panel and the copy record, a group each | New titles "Migration steps", "Preparation failed", "Package rejected", "Workspace import" |
| Migration: configure | One group with parts | One field per line; the headings "Assets", "MSP staff user mapping" and "Custom field mapping" are gone |
| Migration: preflight, run | Heading above the table | Main action beside the title; downloads and "Run migration" under the table; an empty record tab is a plain line |
| Migration: copy, results | Groups with parts | New title "What to copy"; counts are lines, not tiles |
| SLA policy form | Three groups | Takes the whole page, tabs included; one field per line; "Remove" under the fields; "Create policy" reads "Save", at the left |
| SLA business hours | The open schedule is three parts | Working hours are plain lines; "Add holiday" under the table; shared empty state |
| License | "Try Pro for 15 days" is a normal group | No tint and no crown icon |

The tables of the export detail and the feeds of a pulled migration stand in an `overflow-x-auto`
block now, so at 390 px the table scrolls and not the page. In every settings group, a word too long
for the heading ("Benachrichtigungsschwellen") breaks with a hyphen, so it no longer runs under the
button beside it.

Checked in a browser, in light and dark, in English and German: Tax regions at 1440, 1024 and 390 px;
export detail, migration copy, the email provider choice and Microsoft form, SLA policy form and
Escalation at 1440 and 390 px (export and copy: no dark in German). Not opened in a browser: Payments
with Stripe connected, License, Business hours and the other migration steps. Check 390 px with the
sidebar collapsed: open, it leaves 134 px, where the app shell overflows on its own.

Button rows inside a group that the cards before had not judged:

| Kind | Rows | Rule |
|---|---|---|
| Belongs to a dialog | `PriceBooksTab`, `AssetTypesManager`, `AssetStatusesManager`, `RemoteAccessLinksManager`, portal `UserManagementSettings`, `EmailSenderRoutingCards`, `TenantProjectTaskStatusSettings`, two in `BusinessHoursSettings` | Right, unchanged |
| Last column of a table | `ExportsHome`, `CostRatesSettings`, `MigrationPreflightRecordsSection`, `MigrationConnectionsCard`, `MarketplaceIntegrationSettings`, `HuduContactSyncManager`, `HuduKbSyncManager` | Not a save row, unchanged |
| Button of one list row | `PolicyManagement` | Next card |
| Save row of a group | The payment, tax and SLA forms above | `FormActions`, left |
| Action with a label of its own | Authorize in the Microsoft form, "Save configuration" of a migration, "Add rate" of a tax region | `SettingsRow`, left |

Ceilings kept in the four areas:

| Where | Count | Why |
|---|---|---|
| `PriceBooksTab`, `PriceBookImportDialog` | 2, 1 | Headings inside a dialog: the dialogs card decides |
| `EmailProviderConfiguration` | 1 | Title of the edit side panel |
| `MigrationConnectForm` | 1 | Drawn only in the "Start a migration" dialog |
| Spacing of `ExportDetail`, `TenantImportPanel` | 1, 3 | `pl-5`: the indent of a bullet list has no named step |
| Spacing of the other 11 files | 21 | The gap between the icon and the label of a button or tab, see the next brief |

Kept where the check does not look:

| What | Where | Why |
|---|---|---|
| `mr-2`, `gap-1`, `gap-2` beside an icon | Buttons, tabs and row menus, such as `EmailProviderCard` and `TaxRegionsAndRates` | The same icon gap, see the next brief |
| `h-8 w-8` on the button of a row menu | The tables of tax, SLA, price books, service types and categories | About 80 files in the app write it the same way; one table with another size would look different. Goes with the next brief |
| `pl-5` on a bullet list | `TenantImportPanel` | No named step, as above |
| `pl-6` under a checkbox | `MigrationRecordTypePicker` | The help text starts where the label starts: the box and its gap |
| The menu of the multi-select | `SlaPolicyForm` | It opens over the page, not in the group |
| The loading line or skeleton before a screen | SLA screens, email, payments | It stands on the page, not in a group |

#### Brief: the icon gap of the shared `Button`

`Button` sets no distance between an icon and its label, and neither does a tab. So every caller adds `mr-1` or `mr-2` to
the icon, or `gap-2` to the button: 163 times inside settings groups, in 57 files, and more outside.
They stay, and `ui-settings-spacing` counts them, so a file cannot add one. Give `Button` one gap
of its own, remove the classes from all callers in the same change, and lower the ceilings. Check
buttons that hold only an icon, `CreateButton`, and `asChild` links. The button of a row menu sets
`h-8 w-8` in about 80 files: give it one size in the same change. This touches buttons in the
whole app, not only in Settings.

#### Brief: the remaining settings areas

94 headings and missing descriptions in 39 files:

- `AccountManagement` 14 (10 are sub-headings inside groups)
- `AdminWebhooksSetup` 7, all `<h3>` inside dialogs
- `GoogleCalendarProviderForm` 7 and `MicrosoftCalendarProviderForm` 7, the same pattern as the email
  forms
- portal `ServicesSection` 6
- `ExtensionDetails` 4 (descriptions), `EntraReconciliationQueue` 4, `PolicyManagement` 4,
  `BoardsSettings` 4 (2 in dialogs)
- ee `ExtensionsSimple` 3, `UserClientPortfolioEditor` 3, `XeroCsvIntegrationSettings` 3
- `ClientPasswordChangeForm` 2
- one each: `KeyboardShortcutsPanel`, `ClientPortalDomainSettings` (description), `SignInPagePreview`,
  `TeamDetails`, `TeamList`, `TicketNumberingSettings`, `UserManagement` (description),
  `AdminSessionManagement`, `AiUsageSection`, `ExtensionDetailsModal`, `ExtensionPermissions`, ee
  `InstallExtensionSimple`, `NinjaOneIntegrationSettings`, `ManagedTenantUserFilterPanel`,
  `ConnectSsoClient`, `CalendarSyncStatusDisplay`, `SessionManagement`, `ClientUserDetails`,
  `TemplateVariableReference`, `TenantProjectTaskStatusSettings` (in a dialog), `TagDisplaySettings`
- five community edition placeholders in `packages/ee/src/components/settings`: `ExtensionSettings`,
  `Extensions`, `ExtensionsSimple`, `InstallExtensionSimple`, `HuntressIntegrationSettings`

No screen draws `TicketNumberingSettings`, so delete it instead of converting it. It is also the
last file with `justify-start pt-4` on its save row.

838 numbered spacings in 81 files, and more in the components and helpers those files draw, which the
check does not see: open them. The largest: `MarketplaceIntegrationSettings` 128,
`PolicyManagement` 55, `ClientPortalSettings` 44, `TeamsIntegrationSettings` 41,
`AccountManagement` 40, `XeroCsvClientSyncPanel` 40, `ThreecxIntegrationSettings` 28, and the three
Hudu managers for contacts, articles and companies 73 together.

Single places to look at:

- the client picker of a rule in `PolicyManagement`
  (`authorization-bundle-rule-client-scope-*`) set its own full width. That class is removed, so
  look at the picker in the browser check of that card
- the button of a list row in `PolicyManagement`, a hand-made `flex justify-end`

Decide first, because screens outside Settings draw the same component:

| Component | Also drawn on |
|---|---|
| `ClientLocations`, with cards inside a portal group | Client page and its quick view |
| `CoManagedPoolEditor` | Co-managed purchase page |
| `BoardHeader` | Ticketing dashboard |

The two groups inside dialogs, `EntraSharedDirectoryEditorDialog` and
`SalesbuildrOpportunityConflictDialog`, wait for the dialogs card.

### Tables: which columns stay

The rule is in [Tables: which columns stay](../ui/design_guidelines.md#tables-which-columns-stay).
The operator asked on 2026-12-28 for an order on every table, by what is most essential in it, so
every table is listed below, not only the four proof screens.

The proof screens and why:

| Screen | Never leaves | Leaves first, then to the right | Why |
|---|---|---|---|
| Ticket list | Checkbox, title, row menu | Columns that are off by default, board, contact, priority, due date / SLA, assigned to, client, status | People scan it for what is open, for whom and who has it. The board is usually already the filter |
| Clients | Checkbox, name, row menu | Created, URL, type, address, tags, account manager, phone | It is opened to reach a client: phone and account manager answer that |
| Finalized invoices | Checkbox, invoice number, row menu | Auto-pay, accounting sync, finalized date, status, amount, client | Whose invoice and how much. Auto-pay is empty for most clients |
| Xero bulk item mapping | Save, Alga service, Ignore, status | Extra fields, map to, Xero target | The target is what the grid is for. Save and Ignore are the only way to act on a row, and status is the only place that says why a row wasn't saved |

Visible changes on every table:

- The strip "6 columns hidden. Show all" is gone. The button "+6 →" in the header row replaces it, on a
  pale purple fill like the strip had.
- After "Show all", a table that has room for all its columns shows no notice. Before, the strip stayed.
- Columns that hide are no longer the ones without a set width, but the ones the order names.
- Row actions stay in every language. On about 90 tables, by a text scan, they stayed only in English.
- A checkbox column with a set width and its record name stay together at phone width.

Changes on single screens:

- Xero bulk item mapping has no size list of its own any more. The four columns that never leave do
  not fit a phone, so the grid scrolls sideways to status there, with Ignore still in view.
- The checkbox column of the draft invoices is 50 px, as its screen always asked. The table made it 96.
- A title column may shrink to 140 px (180 before), so the ticket list fits a 390 px window.
- The client's ticket tab uses the order of the ticket list.

Left as it is:

- Finalized invoices at 390 px scroll sideways: the list shares its row with the invoice preview
  (operator, 2026-12-28).
- The task lists of project templates and the client portal are not `DataTable`s and keep their own
  hidden-columns row. The task list of a project got the button in the header row on 2026-12-30.
- Extension iframes use the table of `packages/ui-kit`.

### Tables: column widths

The rule is in [Tables: column widths](../ui/design_guidelines.md#tables-column-widths). On 2026-12-29
the operator compared three ways on the real ticket and client lists and chose the third: the kind
alone, the content alone, the content inside the limits of the kind.

A table with room to spare ends where its columns end. On 2026-12-29, after seeing that on real
screens, she decided that **the card ends with it**, toolbar included, but never narrower than its
toolbar row and its paging row need on one line, and that no text is cut beside spare room.

The proof screens, whose columns declare a kind and no width any more:

| Screen | What changed |
|---|---|
| Ticket list | At 1440 px statuses are whole and the title has 333 px (312 before). The status cell shows the small "awaiting" icon; the words show only when a person drags the column wider |
| Clients | At 1440 px 9 columns show (7 before), and the account manager column is 144 px (265 before). The URL and the address are cut |
| Finalized invoices | The checkbox column is as wide as its header needs, and an empty auto-pay column no longer takes 150 px |
| Service categories | Order and the row menu are as wide as their content. At 1440 px the table and its frame end 114 px before the group does |
| Xero bulk item mapping | The pickers share the spare room with the service name. The fields keep at least 140 px |

The client's and the contact's ticket tabs use the columns of the ticket list. The client's tab had a
list of px widths of its own, made for a title that could not narrow; it is gone.

Visible changes on every other table:

- A column with no width of its own is as wide as its content, from 96 to 240 px, instead of 160 to
  280 px by the length of its header.
- Spare room goes first to columns whose content is cut, also past the widest of their kind and past a
  px width, then to text columns only, up to their widest; before, every column was stretched.
- A table that needs less room than there is ends its card: its own frame, or the whole `ListCard` or
  `Card` around it, with what else is in it. The page heading keeps the full width. While the list loads again or finds nothing, the
  card keeps the width it had.
- Text columns, also those with a percent width, narrow to 96 px before a column hides, so more columns
  show in a narrow window.
- A column called `title` keeps at least 220 px (140 before), except on a phone.
- A row menu that the table knows only by its title is as wide as its button and header, not 160 px.
  Row buttons too, up to 180 px; the columns that need more are in the table below.
- A column with a px width is exactly that wide; a longer header ends in "…".
- Plain text that is too long ends in "…". Before, it was cut without a sign.
- The place of the sort arrow is always kept. In a right-aligned header the arrow stands before the word.
- Columns do not move when the page, the sort, a filter or the rows change.
- A dragged width counts when the table decides what fits: text narrows and then a column hides, where
  the table scrolled sideways before. A column can be dragged from 40 px up, with no upper limit.
- A double-click on a column edge fits the column to the rows on screen. Pressing the edge without
  moving it no longer fixes the width.
- After "Show all", columns have the width their content asks for.

Where the card ends, in px, on 2026-12-29 (the width of the frame, or of the list card):

| Screen | Room at 1440 / 1920 / 2560 | Card |
|---|---|---|
| Cost rates | 794 / 1274 / 1914 | 794 / 1076 / 1076 |
| Service requests | 1160 / 1640 / 2280 | 1160 / 1344 / 1344. Name (338) and description (435) are whole at every width |
| Tickets | 1160 / 1640 / 2280 | 1160 / 1640 / 2215 |
| Clients | 1160 / 1640 / 2280 | 1160 / 1640 / 2083 |
| Projects | 1160 / 1640 / 2280 | 1160 / 1607 / 1607 |
| Interactions | 1160 / 1640 / 2280 | 1160 / 1640 / 1682 (full at every width before) |
| Contacts | 1160 / 1640 / 2280 | 1160 / 1640 / 1746 (full before). At 1920 the name and the email are whole |
| User activities | 1160 / 1640 / 2280 | 1160 / 1549 / 1549 (full before) |
| License, seat holders | 1160 / 1640 / 2280 | 1078 (full before) |
| Tax regions and rates | 1160 / 1640 / 2280 | 893 (full before) |
| Contract revenue report | 1160 / 1640 / 2280 | 1160 / 1314 / 1314 (full before) |
| Workflow events | 1160 / 1640 / 2280 | 1160 / 1640 / 2135 (full before) |
| Project templates | 1160 / 1640 / 2280 | Full. The description takes the room: 501 / 981 / 1254, whole at 2560 (356 / 520 / 520 before) |

- A percent width no longer stretches a column. 322 columns in 93 files declare one. It counts only when
  the columns do not all fit at their content, where the widths are what they were, and in a card that is
  wider than its table. A later card removes the declarations and gives these columns their kinds.
- The client's and the contact's ticket tabs, the client's assets and spare-stock pools, the interactions
  feed and the client list had a card of their own around the toolbar and the table. They use `ListCard`
  now, and three of them `ListToolbarRow`, so their filters stand 8 px apart (16 before on the ticket tabs)
  and the contact's filters wrap.
- Six cells capped a value at 220 to 320 px inside their column, in assets, boards, ghost usage, capture
  forms and workflow events. The caps are gone.
- A plain `Card` with a table ends with it too, also when it holds text or fields. So in a stack of cards
  the one with a short table is narrower than its neighbours, as on the tax page.
- A card that holds tabs is as wide as the tab that is open needs: a tab without a table has the full
  width, also after a tab with one (tax rate details, contracts).
- Workflow events had one card for the filters and one for the table. It is one `ListCard` now.
- Boxes drawn by hand around a table are a `Card` now: a license (its details too), a client's software,
  equipment, checklists, contacts and recurring tickets, the enrollments of a sequence, and the client part
  of the Entra diagnostics. On a client the tickets, audits, billing dashboard and marketplace
  subscriptions lost the box around their own cards.
- The arrow column of the tax regions declares `selection`: 48 px instead of 240.
- **Needs a decision:** a settings group (`SettingsSection`) that holds a table keeps its width, so the
  frame of a short table ends inside it: cost rates, 1076 px of 1274 at 1920. The groups of a settings
  page stand under each other at one width.
- A client's billing tab holds forms in one box, and the contracts card inside it ends with its table.
- In a table with percent widths that is short of room nothing changed: a value can still be cut beside a
  wider column, as the email of a contact at 1440 px.

Row buttons cannot end in "…". Every row-actions column whose text buttons need more than 180 px, or
more than the width it had, was measured in ten languages on 2026-12-29 and declares the room of the
longest one. In px:

| Table | Before | Now | English needs | Longest |
|---|---|---|---|---|
| `CreditsTable` | – | 380 | 247 | 379 de |
| `BillingCycles` | – | 310 | 172 | 307 af |
| `ClientContractsTab` (lapsed renewals) | – | 330 | 199 | 330 fr |
| `StockOverview` | – | 310 | 207 | 306 fr |
| `TransfersManager` | – | 420 | 293 | 415 fr |
| `VendorsManager` | – | 340 | 276 | 339 de |
| `GhostUsageReport` (candidates) | – | 250 | 188 | 250 af |
| `GhostUsageReport` (worklist) | – | 470 | 282 | 469 af |
| `LoanersManager` | 260 | 360 | 271 | 355 de |
| `PurchaseOrdersManager` | 230 | 380 | 301 | 375 pt |
| `RmaManager` (case) | 230 | 450 | 287 | 445 af |
| `StockLocationsManager` | 260 | 460 | 289 | 452 es |
| `SalesOrdersManager` | 300 | 370 | 283 | 362 fr, pl |
| `StockUnitsManager` | 300 | 500 | 304 | 494 nl |
| `VendorBillsManager` | 320 | 320, or 430 with accounting export | 182, or 277 | 313, or 428 pl |
| `CampaignsList` | – | 190 | 120 | 186 de |
| `ContentLibrary` | – | 200 | 128 | 195 nl |
| `PostsQueue` | – | 520 | 351 | 519 sv |
| `SoftwareInventoryTab` | – | 200 | 141 | 199 nl |
| `AssetAuditDetail` | 18%, at least 180 | 260 | 209 | 253 it |
| `ManagerApprovalDashboard` | 15% | 250 | 173 | 250 de |
| `CoManagedSeatPanel` | at least 200 | 290 | 204 | 286 nl |
| `UserRoleAssignment` (one role) | 20%, at least 180 | 250 | 221 | 246 nl |
| `RoleManagement`, only with a managed role | 64 | 230 | 172 | 225 de |
| `ServicePrincipalsSettingsTab` | at least 215 | 330 | 224 | 323 nl |
| `ServicePrincipalKeysDialog` | – | 250 | 181 | 248 af |
| `MarketplacePricingPoliciesPanel` | 205, at least 195 | 240, at least 210 | 209 | 237 fr |
| `XcitiumIntegrationSettings` | at least 170 | 220 | 168 | 219 it |
| `SalesbuildrMappingManager` | at least 210 | 430, and the group is `wide` | 347 | 427 pt |
| `SalesbuildrOrdersTable` | – | 230 | 137 | 229 de |
| `EntraClientsTab` (labels wrap) | 250, or 310 | 390, or 470 | 230, or 292 | 388, or 463 nl |

- The room is empty in the shorter languages. With 1118 px for the table (a list page has 1158 in a
  1440 px window) no table shows fewer columns than before this card, except
  `ServicePrincipalsSettingsTab`, which hides "Created by", `PostsQueue`, which hides Campaign, and
  `CreditsTable`, which hides Description. With
  790 px `PostsQueue` shows 2 columns (5 before), `CreditsTable` 3 (5 before), and
  `TransfersManager`, `EntraClientsTab`, `ServicePrincipalsSettingsTab`, `StockUnitsManager`,
  `StockLocationsManager`, `VendorsManager` and the lapsed renewals one fewer.
- These lost a px width that cut their one button and are now measured: `ContractDetail` (Preview),
  `EntraDiagnosticsDialog`, `WorkflowRunDetailsPanel` (steps), `TeamDetails`, `InboundQuarantineQueue`,
  `RoleManagement` and the inbound webhook deliveries.
- In `AssetAuditDetail` and `MarketplacePricingPoliciesPanel` a create button that has no room shows its
  plus alone. Before, its text was cut.
- Still cut: a sales order whose confirmation runs, while its button says "Confirming…" (up to 402 px in
  Polish, 317 in English, 370 given), a vendor bill whose export failed shows two buttons, a badge and "Retry" (up to 595 px
  in German, 367 in English, 430 given), and a user with several roles has one button per role.

A px width was chosen while the table still stretched; now it is exact, and what it cuts stays cut
beside an empty card. On 2026-12-29 the header of every column with a px or rem width, and its badges,
dates, amounts and fixed phrases, were measured in ten languages. A column whose width cut one of them
lost it, and declares its kind when it is not short text. Checkbox and menu columns that asked for 40 to
72 px without a kind got the 96 px of short text; they declare `selection` or `actions`.

| Table | Was cut |
|---|---|
| `AutomaticInvoices` (ready) | The service period (209 px for "Dec 28, 2026 – Jan 28, 2027", 128 given), the amount phrase, "Generate month-end invoice" |
| `ClientContractsTab` | Status badges in seven languages (149 px in Dutch, 112 given), dates in Portuguese, the header of the billing frequency, the "Actions" header |
| `ClientContractLineDashboard`, `ClientEquipmentTab` | Amounts and "View asset" outside English |
| `WorkflowList` | "12 skipped", "Unpublished changes", the trigger, the last change. The name takes the spare room |
| `WorkflowEventList`, `WorkflowLaunchSkipsDrawer`, `WorkflowRunDetailsPanel` | Status and level badges, ids, dates in some languages |
| `EntraClientsTab`, `EntraConsole`, `EntraHistoryTab`, `EntraDiagnosticsDialog` | Result badges outside English, number headers, the remedy text |
| `Extensions` | The name and the author |
| `TeamDetails` | A person with several roles |
| `StockOverview` | Long product names |
| `TaxComponentEditor`, `TaxHolidayManager`, `TaxThresholdEditor`, `Schedules`, `BusinessHoursSettings`, `AdminWebhooksSetup`, `AnswerMappingSection` | The "Actions" header, also in English |
| `McpServerSettings` | The status badge in Polish |
| `ProjectBillingReviewTab`, `RateReviewDialog`, `MarketplacePriceBookPreviewPanel`, `SmartSearchResults`, `RecurringTicketsClientSection`, `RecurringClientsSection`, `PriceBooksTab` | No text: a checkbox, number or menu column had more room than it needs, or a few pixels too few |

- `AutomaticInvoices` keeps 325 px for its status, also on a page without a month-end button (215 px in
  English, 321 in Dutch): a narrower column would move when the page turns. With 818 px for the table
  the service period is the first to hide; before, all columns showed and the button was cut.
- `EntraClientsTab` hides "Users" in Polish and Afrikaans with 1118 px when the directory is shared.

A column that declares nothing counts as short text and narrows to 96 px before a column hides. In a
full table that cut badges and dates, and in a right-aligned cell the first digits of an amount: sales
orders at 1440 px showed ".00" for "$846.00 Ready". On 2026-12-29 the badge, date and amount columns of
the lists with wide row buttons, and of other lists with many columns, got their kind. They keep their
content and hide in their order; the text columns narrow as before.

- These lists changed: the inventory managers, write-offs and ghost usage; drafts, quotes and quote
  approvals; contracts, renewals, contract, profitability and spend reports; credits, hour blocks and
  the invoicing history; a client's contracts and invoices; assets and checkouts; the client portal's
  devices; the opportunity pipeline; campaigns, content and posts; time sheet approvals; co-managed
  tickets; recurring tickets and ticket templates; workflow schedules, service principal keys and
  Salesbuildr orders. The row of each table below says "some".
- `Projects` declares the kind of every column and no width. At 1440 px it shows 8 columns; Created and
  Contact are hidden. The name has 260 px, and numbers, statuses and dates are whole. A status that is
  too long ends in "…".
- The column that names the row has a kind too in the lists with wide row buttons. As short text it was
  cut beside a nearly empty actions column: on stock units at 1440 px four serial numbers read
  "SN-YEA-…". The serial number of a stock unit is an `identifier`; a stock location, a vendor, a post,
  a loaner (its cell holds the serial number and the SKU) and the client of credits, billing cycles and
  lapsed renewals are a `name`. A name keeps 220 px, so other columns hide sooner: stock units hides
  Warranty expires at 1440 px. By calculation, with long values: posts hide Campaign at 1440 px, and
  also Channel and Scheduled at 1280; at 1280 vendors hide Payment terms, stock locations the type and
  loaners Loaned. `TransfersManager` stays as it is: From and To name the row together.
- `CreditsTable`: "Expires in 5 days" and "$8,750.00 of $12,500.00" were cut beside a nearly empty
  actions column. Both columns are a `status`, which takes up to 200 px of content, so they are whole or
  hidden. Description hides at 1440 px, Status also at 1280. A balance over 200 px, such as two amounts
  over $100,000 (210 px), still ends in "…".
- The checkbox column of `DraftsTab` is a `selection`. In its 50 px the place kept for the sort arrow left
  a third of the header's checkbox.
- Right-aligned groups in a cell that is too narrow lose their end, not their beginning, on every table.
- Tag cells are measured with their chips and buttons: `TagManager` shows new tags and passed permissions
  in the render that brings them, and `ClientsList` and `Projects` pass `cellsLoading` until both are there.

On 2026-12-29 the rest followed: every column of every table declares its kind, 1,470 columns in 219
files. That includes the columns that came with the list filter work.

- No percent width is left (203 before), and of the 410 px and rem widths and minimums 36 columns keep one.
- Caps inside cells are gone where they fought the column: the last error of a schedule, the schema of a
  workflow event, steps and errors of a workflow run, the URL template of a remote access link, the next
  action of a deal, the pricing field of a contract line preset.
- The kinds did not change, only what they are said to hold: a drag handle and a row arrow are a
  `selection`, a switch with a long heading and a type with an icon are a `status`, a number field is a
  `number`, a picker in a row is a `control`.
- Some long lists hide more columns than before: badges, dates and amounts no longer narrow below their
  content, and a name keeps 220 px. Measured at 1440 px: `AssetAuditsList` hides one (Shared),
  `CheckoutLedger` two and `LoanersManager` one; each hid none before. `StockLocationsManager` hides none.
  At 1100 px `LoanersManager` shows only Serial and its row buttons: they take 580 of its 786 px, and
  Client, the next to stay, needs more than the rest. "Show all" brings the columns back. An open
  `AssetAuditDetail` was not measured.
- The Source of `TicketActivityTimeline` and the responsible organization of `QualifiedTicketList` hold a
  badge, so they are a `status`. In a drawer of 48rem Source hides, as it did as `text`.
- Three lint rules keep it so: `ui-table-column-kind`, `ui-table-column-percent` and
  `ui-table-column-fixed-width`.

Measured in a browser on 2026-12-29, in px, before and after the kinds were declared. Light and dark are
the same, and no page scrolls sideways at 390 px.

| List | Window | Before | After |
|---|---|---|---|
| Tickets | 1440 | Table 1126, 6 hidden, title 285, status 199 | The same: its kinds were declared before |
| Clients | 1440 | Table 1126, 1 hidden, name 220 | The same: its kinds were declared before |
| Contacts | 1440 | Table 1126, 0 hidden, name 173, 8 names cut | Table 1126, 0 hidden, name 260, 2 names cut |
| Contacts | 1100 | 1 hidden, name 111, every name cut | 3 hidden, name 242, 2 names cut |
| Interactions | 1440 | Table 1158, 0 hidden, title 341, status 191, date 126 | Table 1158, 0 hidden, title 408, status 178, date 111 |
| Interactions | 1100 | 0 hidden, every status badge cut | 1 hidden, badges, people and dates whole |
| Client contracts | 1440 | Table 1126, 0 hidden, name 208, PO number cut in 4 rows | Table 1126, 0 hidden, name 231, nothing cut |
| Client contracts | 1100 | 1 hidden, client, name, frequency and PO number cut | 3 hidden, nothing cut |

Boards (settings), after the operator's comment of 2026-12-30. The SLA policy was measured before its name
had loaded (87 px, the name cut); the table now waits for the names and figures (105 px, whole). The bar
of the ticket load is 150 px instead of 110. The counts at the end of the filter row stood 72 px past the
table at 1440 px and now end with it, by `SettingsList`. The other settings lists with something at the
end of a row above the table use it too: email templates, SSO bulk assignment, Xcitium with its device
dialog, Action1, Salesbuildr, the Entra sync history, the accounting mappings (the row with Bulk map
and Add, and the row with Save all in the bulk grid), the holidays of a business hours schedule and the
delivery log in the dialog of an inbound webhook.
Measured in the bulk grid of the Xero CSV clients: at 1920 px the table ends 568 px before its group, and
Save all, Bulk map and Add end with it; at 1440 px 88 px before. The holidays end 595 px before their
group at 1920 px and 115 px at 1440 px, and Add holiday ends with them; the delivery log and its page
count end 183 px before the edge of the dialog's content. The rest of these lists, and the mapping table
outside bulk mode, were not opened in a browser with rows.

Left as it is:

- A hand-written width is left on 36 columns in 34 files, each with its reason beside it. The baseline
  of `ui-table-column-fixed-width` names them. They are the row buttons of the first table above, the
  buttons of `Extensions` (380) and `EmailTemplates` (190), the status and amount of
  `AutomaticInvoices` (ready), and the rate limit of `AdminApiKeysSetup` (230: number fields and up to
  three buttons in one cell).
- Settings pages keep their layout. By calculation, with the start width of each kind instead of the
  measured content, two settings tables hide a column at 1440 px although their group is `wide`:
  `ServicePrincipalsSettingsTab` (Created by and Last used) and `EntraTenantMappingTable` (Primary
  domain).
- **Needs a decision:** a badge cell that needs more than the 200 px of a `status` is still cut in a full
  table, as before. Seen in the client portal's tickets at 1440 and 1100 px ("Awaiting support response"
  beside the status, which shrinks to its dot) and in the user activities at 1440 px (a long priority
  loses its arrow). Either `status` gets a wider limit, for every table, or these cells hold less.
- A list sorted by a column that does not fit loses that sort and shows its rows in the order it got
  them, as before this card. `Projects` is one: its default sort is Created.
- Tables whose cells load after their rows and that do not pass `cellsLoading` are measured without
  those cells. Drafts is one: its sync state comes later.
- Measured widths are not stored between visits.

#### Every table and its order

Read from the column definitions on 2026-12-28. "Row actions" says how the table knows that column:
**marked** with `keep: 'always'`, by its **id**, or — when there is none. No table depends on the
English word any more. Since 2026-12-29 every column of every table declares its kind.

**assets**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `AssetDashboardClient` | Checkbox, Name | Details, Import source, Group, Manufacturer, Model, Location, Tag, Patching, Coverage, Type, Assigned to, Due, Held by, Status, Agent, Client | id | yes |
| `AssetAuditDetail` | Asset | Marked at, Method, Type, Marked by, Serial / tag, Result | marked | yes |
| `AssetAuditsList` | Audit | Shared, Started by, Expected, Present, Completed, Started, Location, Unexpected, Missing, Status, Client | — | yes |
| `CheckoutLedger` | Item | Source, Note, Acceptance, Checked in, Checked out, Client, Due, Holder | — | yes |
| `CustodyQueue` | Asset | Purpose, Location, Ticket, Days held, Follow up, Holder, Client, Next action | marked | yes |
| `LicenseDetail` | Holder | Note, Checked out, Expected check-in | marked | yes |
| `LicensesList` | License | Expires, Client, Seats | marked | yes |
| `AssetNumberingSettings` | Client | Prefix | id | yes |
| `AssetStatusesManager` | Drag handle, Status | Built-in, In use, Lifecycle | id | yes |
| `AssetTypesManager` | Name | Order, Fields, Identifier | id | yes |
| `RemoteAccessLinksManager` | Checkbox, Button label | URL template | id | yes |
| `SoftwareInventoryTab` | Name | Install date, Publisher, Version | marked | yes |

**auth**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `PermissionsMatrix` (role) | Resource | Special actions, Delete, Update, Create, Read | — | yes |
| `PermissionsMatrix` (resource) | Role | Special actions, Delete, Update, Create, Read | — | yes |
| `RoleManagement` | Role name | Description, Portal | id | yes |

**billing**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `ErroredSyncOpsDialog` | Item | Export batch, When, Operation, Error | — | yes |
| `AutomaticInvoices` (ready) | Checkbox, Client / group | Service period, Amount, Status | — | yes |
| `AutomaticInvoices` (history) | Client | Cadence source, Assignment scope, Invoice window, Service period, Invoice | marked | yes |
| `BillingCycles` | Client | Contract, Anchor, Current billing cycle | marked | yes |
| `ContractLines` (contractLine) | Contract line name | Is custom, Billing frequency, Contract line type | marked | yes |
| `ContractLines` (planService) | Service name | Unit of measure, Custom rate, Quantity | id | yes |
| `CreditApplicationUI` | Amount available, Select | Created, Expiration | marked | yes |
| `FixedContractLinePresetServicesList` | Service name | Billing method, Category, Pricing, Default rate, Quantity | marked | yes |
| `FixedContractLineServicesList` | Service name | Category, Billing method, Default rate, Quantity | marked | yes |
| `InactiveLineWorkNotices` | Client | Technician, Service, Work date, Quantity, Contract line | — | yes |
| `InvoiceTemplates` | Template name | Type, Default | marked | yes |
| `LateHourlyTimeNotices` | Client | Closed service period, Service, Technician, Work date, Status, Hours | — | yes |
| `UsageTracking` | Client | Contract line, Usage date, Quantity, Service | marked | yes |
| `ContractLinesOverview` | Contract line name | Billing frequency, Contract line type | marked | yes |
| `GenericContractLineServicesList` | Service name | Derived config type, Billing method, Service type, Unit of measure, Custom rate, Quantity | marked | yes |
| `ClientContractsTab` (clientContract) | Client | Source template, PO, Billing frequency, Start date, End date, Status, Contract name | marked | yes |
| `ClientContractsTab` (upcomingRenewal) | Client | Type, Renewal draft, Renewal, Days until due, Status, Decision due, Contract | marked | yes |
| `ClientContractsTab` (lapsedAutoRenew) | Client | Renewal draft, Days since end, Term ended, Contract | marked | yes |
| `ContractDetail` | Invoice #, Preview | Invoice date, Due date, Status, Amount | marked | yes |
| `Contracts` (template) | Contract name | Description, Status | marked | yes |
| `Contracts` (clientContract) | Client | Source template, Start date, End date, Status, Contract name | marked | yes |
| `Contracts` (Drafts) | Contract name | Created, Last modified, Client | marked | yes |
| `PricingSchedules` | Effective date | Notes, End date, Applies to, Custom rate | marked | yes |
| `TemplatesTab` | Template name | Description, Status | marked | yes |
| `DocumentTemplatesPage` | Name | Source, Default, Class | marked | yes |
| `DraftsTab` | Checkbox, Invoice number | Quickbooks sync, Invoice date, Due date, Status, Amount, Client | marked | yes |
| `FinalizedTab` | Checkbox, Invoice number | Auto-pay, Quickbooks sync, Finalized date, Status, Amount, Client | marked | yes |
| `ProjectBillingReviewTab` | Checkbox, Project | Trigger, Days waiting, Description, Client, Amount | marked | yes |
| `QuoteApprovalDashboard` | Quote # | Quote date, Valid until, Status, Title, Amount, Client | — | yes |
| `QuoteDocumentTemplatesPage` | Name | Source, Default | marked | yes |
| `QuoteTemplatesList` | Title | Created, Currency, Items | marked | yes |
| `quotes/QuotesTab` | Quote # | Date, Title, Status, Total, Client | marked | yes |
| `ContractReports` (revenue) | Contract | Status, Total billed (YTD), Monthly recurring, Client | — | yes |
| `ContractReports` (expiration) | Contract | Auto-renew, Monthly value, Days until expiration, End date, Client | — | yes |
| `ContractReports` (bucketUsage) | Client | Valid from, Status, Rate / hr, Remaining value, Expires, Overage, Utilization, Total hours, Used hours, Remaining, Contract, Service | — | yes |
| `ProfitabilityReport` | Client, agreement or ticket | Attribution, EHR, Hours, Material cost, Labor cost, Margin %, Revenue, Margin | — | yes |
| `SpendByBillingProfileReport` | Billing profile | Charges, Tax, Net, Fell back to default, Change, Total | — | yes |
| `CreditsTable` | Client | Description, Status, Expires, Balance | marked | yes |
| `HourBlocksSection` | Block | Source, Expiration, Value, Status, Remaining | marked | yes |
| `ExternalTaxBatchImportDashboard` | Invoice | Created, System, Amount, Client | marked | yes |
| `CostRatesSettings` | User | Effective to, Effective from, Status, Hourly cost | marked | yes |
| `PriceChangeRolloutDialog` | Client | Delta, Line, Contract, Rate at date, New | — | yes |
| `ProductsManager` | Checkbox, Product | Label, Tax rate, Type, Category, SKU, Active, Pricing | marked | yes |
| `RateReviewDialog` | Checkbox, Contract | Confidence, Current rate, Catalog rate, Proposed | — | yes |
| `ServiceCatalogManager` | Checkbox, Service name | Contracts, Tax rate, Unit, Service type, Billing method, Pricing | marked | yes |
| `ServiceCategoriesSettings` | Name | Order, Description | marked | yes |
| `ServiceTypeSettings` | Name | Order, Description | marked | yes |
| `TaxComponentEditor` | Name | Seq, Date range, Compound tax, Rate | id | yes |
| `TaxHolidayManager` | Start date | Status, Description, End date | id | yes |
| `TaxRegionsAndRates` | Row arrow, Region | Rates, Current rate | id | yes |
| `TaxThresholdEditor` | Min amount | Max amount, Rate | id | yes |

**client-portal**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `AppointmentsPage` | Service | Technician, Status, Date & time | marked | yes |
| `ClientDevicesPage` | Name | Updated, Location, Type, Assigned to, Status | marked | yes |
| `ClientEquipmentPage` | Name | Quantity, Held by, Acceptance, Due back | — | yes |
| `HoursByServiceTab` | Service | Service type, Hours | — | yes |
| `InvoicesTab` | Invoice # | Invoice date, Status, Amount | marked | yes |
| `billing/QuotesTab` | Quote # | Date, Title, Status, Amount | — | yes |
| `UsageMetricsTab` | Service | Unit of measure, Quantity | — | yes |
| `ClientCheckoutLedgerPage` | Item | Returned, Checked out, Type, Qty, Held by, Expected back, Status | — | yes |
| `ProjectsOverviewPage` | Project name, Details | Project #, Start date, End date, Status | marked | yes |
| `ClientAuditReportDetail` | Device | Location, Type, Serial / tag | — | yes |
| `ClientAuditReportList` | Location | Devices not expected here, Devices found, Devices not found, Audited | — | yes |
| `ClientWarrantyReport` | Device | Location, Type, Serial / tag, Time remaining, Warranty ends | — | yes |
| `UserManagementSettings` | First name | Phone, Last login, Roles, Status, Email, Last name | id | yes |
| `TicketList` | Title | Priority, Due date, Assigned to, Last updated, Status | — | yes |

**clients**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `ClientChecklistsTab` | Name | Items, Status | — | yes |
| `ClientContractAssignment` | Contract name | Billing profile, Description, Contract lines, Start date, Renewal, End date, Status | marked | yes |
| `ClientContractLineDashboard` (invoice) | Invoice number | Invoice date, Due date, Status, Balance due, Amount | — | yes |
| `ClientContractLineDashboard` (hours) | Service | Hours | — | yes |
| `ClientContractLineDashboard` (usage) | Service | Unit, Quantity | — | yes |
| `ClientEquipmentTab` (salesOrder) | Order number | Ordered, Amount, Status | — | yes |
| `ClientEquipmentTab` (equipment) | Product, Asset | SKU, Delivered, Serial number | marked | yes |
| `ClientEquipmentTab` (rma) | RMA number | Opened, Serial number, Product, Status | — | yes |
| `ClientsImportDialog` | Client name | Row, Exists, Email, Issues, Status | — | yes |
| `ClientsList` | Checkbox, Name | Created, URL, Type, Address, Tags, Account manager, Phone | marked | yes |
| `ServiceCatalog` | Service name | Unit of measure, Category, Default rate | marked | yes |
| `ClientSoftwareView` | Title | Versions, Last seen, Assets | — | yes |
| `ClientContactsList` | Checkbox, Name | Portal invitation, Location, Role, Phone number, Email | id | yes |
| `Contacts` | Name | Created, Tags, Location, Phone number, Email, Client | id | yes |
| `ContactsImportDialog` | Name | Row, Exists, Email, Issues, Status | — | yes |
| `OverallInteractionsFeed` | Title | Status, User, Contact, Date, Client | — | yes |

**ee**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `Schedules` | Schedule | Last error, Last fire, Trigger type, Workflow, Next fire / run at, Status | marked | yes |
| `WorkflowList` | Checkbox, Name | Version, Last modified, Trigger, Status | id | yes |
| `ClientMarketplaceAllocationsPanel` (pool) | Product | Attribution source, Effective window, Shared pool, Status, Attributed quantity | — | yes |
| `ClientMarketplaceAllocationsPanel` (subscription) | Product | Term, Provider, Status, Subscription, Attributed quantity | — | yes |
| `MarketplacePriceBookPreviewPanel` | Product | Row, Source of authority, Suggested retail, Supplier offer, Wholesale cost, MSP sell price (catalogue) | — | yes |
| `MarketplacePricingPoliciesPanel` | Policy | Version, Cost authority, Repricing timing, Status, Rule | marked | yes |
| `ProductMarketplacePanel` | Offer / SKU | Source of authority, Vendor, Term, Effective wholesale cost | marked | yes |
| `ServicePrincipalKeysDialog` | Description | Last used, Expires, Status | marked | yes |
| `ServicePrincipalsSettingsTab` | Name | Created by, Last used, Act-as, Type, Active keys, Roles, Status | marked | yes |
| `Extensions` | Extension | Domain, Author, Version | marked | yes |
| `Action1IntegrationSettings` | Action1 organization | Last sync, Match user to contact, Alga client | — | yes |
| `DattoRmmIntegrationSettings` | Datto site | Billing profile, Default contact, People, Auto-sync, Alga client | — | yes |
| `EntraTenantMappingTable` | Entra tenant | Primary domain, Default role, Provisioning mode override, Portal access group, Suggested client, Status, Select client | marked | yes |
| `LevelIoIntegrationSettings` | Level group | Billing profile, Default contact, People, Auto sync, Mapped client | — | yes |
| `SalesbuildrIntegrationSettings` | Type | Finished, Checked, Conflicts, Sent, Need attention, Result | — | yes |
| `TaniumIntegrationSettings` | External scope | Billing profile, Default contact, People, Auto sync, Mapped client | — | yes |
| `UniFiCredentialsPanel` | Key | Last checked, Consoles reached, Type, Last error, Status | marked | yes |
| `UniFiIntegrationSettings` | UniFi site | Default contact, Reached by, Auto sync, Mapped client | — | yes |
| `XcitiumDeviceBrowser` | Checkbox, Device | Enrollment owner, Operating system, Alga asset, Status | — | yes |
| `XcitiumIntegrationSettings` | Xcitium company | Last import, Match owner to contact, Alga client | marked | yes |
| `EntraClientsTab` | Client | Users, Last sync, Result | marked | yes |
| `EntraConsole` | Client | Made inactive, Changed, Created, Linked, Result | — | yes |
| `EntraDiagnosticsDialog` | Client, Details | Tenant, Remedy, Status | marked | yes |
| `EntraHistoryTab` | When | Succeeded, Clients, Trigger, Scope, Failed, Result | — | yes |
| `huntress/OrganizationMappingManager` | Huntress organization | Billing profile, Default contact, People, Status, Create tickets, Alga client | — | yes |
| `ninjaone/OrganizationMappingManager` | NinjaOne organization | Billing profile, Default contact, People, Status, Auto-sync, Alga company | — | yes |
| `SalesbuildrMappingManager` | AlgaPSA record | Status, Salesbuildr record | marked | yes |
| `SalesbuildrOrdersTable` | Order | Received, Status | marked | yes |
| `PolicyManagement` | Bundle | Type, Updated, Assignments, Status | marked | yes |
| `StripeImportReview` | Stripe customer | Auto-pay, Status, Saved payment methods, Import to | — | yes |
| `SsoBulkAssignmentForm` | Checkbox, Email | Last login, Status, Name, Linked providers | — | yes |
| `WorkflowEventList` | Event | Payload, Schema, Correlation, Matched run, Created, Status | — | yes |
| `WorkflowLaunchSkipsDrawer` | Received | Message, Reason, Event | — | yes |
| `WorkflowRunDetailsPanel` (log) | Timestamp | Correlation, Event, Step, Level, Message | — | yes |
| `WorkflowRunDetailsPanel` (audit) | Timestamp | Details, User, Operation | — | yes |
| `WorkflowRunDetailsPanel` (stepTimeline) | Step path | Next retry, Attempt, Started, Type, Duration, Error, Status | marked | yes |
| `SmartSearchResults` | Match, plus those of the list searched | As the list searched | marked | yes |

**integrations**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `AccountingMappingBulkGrid` | Save, Alga service, Ignore, Status | Extra fields, Map to, Xero target | — | yes |
| `AccountingMappingModuleView` | Alga record | Extra fields, External record | marked | yes |
| `InboundQuarantineQueue` | Subject | Ticket, Mailbox, Status, Received, Reason, Sender | marked | yes |
| `RmmUserContactMappingPanel` | Signed-in user | Devices, Matched by, Contact | — | yes |
| `TacticalRmmIntegrationSettings` | Tactical organization | Billing profile, Default contact, People, Auto-sync, Alga client | — | yes |

**inventory**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `ClientStockPoolsSection` | Product | Checked out, Location, On hand | marked | yes |
| `CycleCountsManager` | Location | Started, Progress, Status | marked | yes |
| `GhostUsageReport` | Ticket # | Category, Board, Assigned to, Closed by, Closed, AI verdict, Client, Title | marked | yes |
| `InventoryValueReport` | Product | Unit cost, Location, Quantity, Value | — | yes |
| `LoanersManager` | Serial | Contact, Loaned, Product, Due, Client | marked | yes |
| `MarginReport` | Product | Qty sold, COGS, Margin %, Revenue, Margin | — | yes |
| `PurchaseOrdersManager` | PO number | Expected, Received, Amount, Status, Vendor | marked | yes |
| `RmaManager` (case) | RMA # | Ticket, Type, Credit at stake, Returned unit, Vendor, Return by, Client, Status | marked | yes |
| `RmaManager` (dead) | RMA # | Client, Returned unit, Days remaining, Due date, Credit at stake, Vendor | — | yes |
| `SalesOrdersManager` | SO number | Currency, Invoice mode, Invoiceable, Fulfillment, Amount, Status, Client | marked | yes |
| `StockLocationsManager` | Name | Assigned to, Type, Status, Stock | marked | yes |
| `StockLocationsManager` (stock) | Product | SKU, On hand, Available | — | yes |
| `StockOverview` | Checkbox, Product | SKU, Status, Available | marked | yes |
| `StockOverview` (level) | Location | On hand, Available | — | yes |
| `StockUnitsManager` | Serial number | MAC address, Unit cost, Warranty expires, Client, Location, Status, Product | marked | yes |
| `TransfersManager` | From | Received, Dispatched, Status, To | marked | yes |
| `VendorBillsManager` | Bill # | PO, Due, Status, Total, Vendor | marked | yes |
| `VendorsManager` | Vendor | Payment terms, Status, Contact, Email | marked | yes |
| `WriteOffsReport` (user) | User | Events, Found / added, Written off, Net | — | yes |
| `WriteOffsReport` (row) | When | By, Reason, Location, Type, Value, Qty, Product | — | yes |

**jobs**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `JobHistoryTable` | Job name | Created, Completed, Started, Status | — | yes |
| `RecentJobsDataTable` | Job name | Duration, Ended, Started, Status | — | yes |

**marketing**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `CampaignsList` | Name | End, Start, Status | marked | yes |
| `CaptureFormsList` | Name | Slug, Campaign, Capture URL, Status | marked | yes |
| `ChannelsList` | Name | Active, Handle / URL, Platform | marked | yes |
| `ContentLibrary` | Title | Updated, Variants, Campaign | marked | yes |
| `PostsQueue` | Content | Campaign, Channel, Scheduled, Status | marked | yes |
| `SequencesView` | Contact | Next send, Progress, State | marked | yes |

**msp-composition**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `MspClientAssets` (group) | Name | Location, People, Members, Kind | — | yes |
| `MspClientAssets` | Name | Location, Patching, Coverage, Held by, Agent | — | yes |
| `MspClientTickets` | Title | Columns off by default, Board, Contact, Priority, Due date / SLA, Assigned to, Status | — | yes |
| `MspContactTickets` | Title | Columns off by default, Board, Contact, Priority, Due date / SLA, Assigned to, Client, Status | — | yes |

**notifications**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `EmailTemplates` | Name | Language, Subject | marked | yes |
| `InternalNotificationCategories` | Name | Description, Default for users, Priority, Enabled | marked | yes |
| `NotificationCategories` | Name | Description, Default for users, Enabled | marked | yes |

**opportunities**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `PipelineList` | Deal | Owner, One-time, Confidence, Next action, Recurring, Stage | — | yes |
| `QueueActionsTable` | Next action | Value, Due, Client | marked | yes |
| `OpportunityReportsView` | Stage | One-time, Recurring, Deals, Weighted forecast | — | yes |

**projects**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `PhaseTaskImportDialog` | Task | Row, Status, Phase, Issues, Valid | — | yes |
| `Projects` | Project name | Created, Contact, Tags, Number, Project manager, Deadline, Status, Client | id | yes |
| `ProjectTemplatesList` | Name | Last used, Times used, Description, Category | marked | yes |
| `ProjectStatusSettings` | Name | Order, Status | id | yes |

**reference-data**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `PrioritySettings` | Name | Order, Color, Type | id | yes |

**scheduling**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `AvailabilitySettings` (configuredUsers) | User name | Status | id | yes |
| `AvailabilitySettings` (configuredServices) | Service name | Max per day, Without contract, Duration (min) | id | yes |
| `time-entry/TimePeriodList` | Start date | Last day | marked | yes |
| `ManagerApprovalDashboard` | Checkbox, Employee | Status, Period | id | yes |
| `time-entry/TimePeriodList` | Checkbox, Period | Last entry, Days logged, Hours entered, Status | id | yes |

**server**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `MyRequestsTable` | Request, Details | Ticket, Submitted, Status | marked | yes |
| `EmailLogsClient` | Time | Ticket, Subject, Status, Recipient | — | yes |
| `AnswerMappingSection` | Checkbox, Question | Rule id, Destination, Field | id | yes |
| `ServiceRequestsManagementPage` | Name | Description, Updated, State | marked | yes |
| `SubmissionMappingPanel` | Question | Destination, Before, Detail, After, Result, Target | — | yes |
| `CoManagedArchive` | Client | Files, Records, Archived | id | yes |
| `CoManagedCombinedOverview` | Client | Seats allocated, Seats used, Access type, State | id | yes |
| `CoManagedCustomerTickets` | Ticket | Board, Entered, Priority, Customer, Status, Title | — | yes |
| `CoManagedDelegatedAdministration` | Technician | Can edit, Record | id | yes |
| `CoManagedOverview` | Client | Workspace, Seats, Status | id | yes |
| `CoManagedPolicyEditors` | Name | Access | marked | yes |
| `CoManagedPolicyPanel` (grant) | Shared | Access | — | yes |
| `CoManagedPolicyPanel` (assignment) | Assigned | Role | — | yes |
| `CoManagedProjectTaskQueue` (task) | Task | Assigned to, Organization, Project | — | yes |
| `CoManagedProjectTaskQueue` (project) | Project | Access, Organization | — | yes |
| `CoManagedRelationshipHistory` | Event | Revision, By, When | — | yes |
| `CoManagedSeatPanel` | Name | Email, Status | id | yes |
| `CoManagedSeatSharedProjects` | Project, Shared with technicians | — | marked | yes |
| `QualifiedTicketList` | Checkbox, Ticket | Updated, Workspace, Responsible organization, Priority, Status, Title | — | yes |
| `OpportunityForecastView` | Deal | Currency, Why it is counted, Floor | — | yes |
| `PriceBookImportDialog` (row) | Item | Row, Kind, Currency, Item action, Change, Current price, Outcome, New price | — | yes |
| `PriceBookImportDialog` (impact) | Client | Pricing basis, Service period, Line, Contract, Rate | — | yes |
| `PriceBooksTab` (reactivationImpact) | Client | Hourly and usage rates, Currency, Pricing basis, Service period, Contract line, Current → restored, Contract | — | yes |
| `PriceBooksTab` (reactivationItem) | Item | Currency, Kind, Current, Restored | — | yes |
| `PriceBooksTab` | Name | Applied, Applied by, Currencies, Items, Effective date, Status | id | yes |
| `ChecklistTemplatesSettings` | Name | Description, Available to, Items, Status | marked | yes |
| `ExternalSystemsSettings` | Label | Key, URL template | id | yes |
| `InteractionStatusSettings` | Name | Order, Default, Status | id | yes |
| `InteractionTypeSettings` | Name | Order | marked | yes |
| `SeatTechnicianUsers` | Name | Client, Email, Status | id | yes |
| `TeamDetails` | Member | Role | id | yes |
| `UserList` | First name | Client, Last login, Role, Email, Last name | marked | yes |
| `AllowedDownloadHostsCard` (builtin) | Host, Allowed | Used for | marked | yes |
| `AllowedDownloadHostsCard` (custom) | Host | Added by, Added on, Note | marked | yes |
| `McpServerSettings` (idp) | Provider | Directory, Status | — | yes |
| `McpServerSettings` (agent) | Name | Provider, Agent ID, Status | marked | yes |
| `McpServerSettings` (audit) | When | Status, Result, Action | — | yes |
| `ApiKeysSetup` | Description | Created, Last used, Expires, Status | id | yes |
| `SecretsManagement` | Name | Description, Last accessed, Last updated | id | yes |
| `AdminApiKeysSetup` | User | Created, Rate limit, Last used, Expires, Status, Description | id | yes |
| `AdminWebhooksSetup` (inbound) | Name | Last delivery, Handler, Active | marked | yes |
| `AdminWebhooksSetup` (outbound) | Name | Connection, Expires, Owner, Last delivery, Success, Status | marked | yes |
| `AdminWebhooksSetup` (inboundDelivery) | Received | Duration, Response, Status | marked | yes |
| `UserRoleAssignment` | User | Email, Roles | marked | yes |

**sla**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `BusinessHoursSettings` (schedule) | Name | Timezone | marked | yes |
| `BusinessHoursSettings` (holiday) | Holiday name | Date | marked | yes |
| `EscalationManagerSettings` | Board | Level 3, Level 2, Level 1 | — | yes |
| `SlaPolicyList` | Name | Description, Default | marked | yes |

**tickets**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `TicketImportDialog` | Title | Row, Client, Issues, Status | — | yes |
| `CannedResponsesPage` | Name | Preview, Available to, Category, Status | id | yes |
| `RecurringClientsSection` | Client | Assets, Overrides, Location, Contact, Active, Next due | id | yes |
| `RecurringHistorySection` | Due | Reason, Ticket, Status, Client | — | yes |
| `RecurringTicketsClientSection` | Name | Overrides, Active, Status, Schedule, Next due | marked | yes |
| `RecurringTicketsPage` | Name | Clients, Status, Schedule, Next due | — | yes |
| `BoardsSettings` | Name | Automation, Statuses, SLA policy, Ticket load, Default agent | id | yes |
| `CategoriesSettings` | Name | Order, Board | marked | yes |
| `TicketTemplatesPage` | Name | Schedules, Checklist items, Board, Client, Ticket title, Status | id | yes |
| `SeatEffortCard` | Date | Notes, Duration | — | yes |
| `TicketActivityTimeline` | Event, Details button | Source, Actor, When | marked | yes |
| `TicketEmailNotifications` | Time | Error, Subject, Status, Recipient | — | yes |
| `TicketingDashboard` | Checkbox, Title | Columns off by default, Board, Contact, Priority, Due date / SLA, Assigned to, Client, Status | marked | yes |

**ui**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `ContactPickerDialog` | Name | Phone, Email | marked | yes |
| `SpreadsheetColumnMappingStep` | Source column, Maps to | Sample values | marked | yes |
| `RecordsImportProgress` | Name | Row, Detail, Message, Status | — | yes |

**user-activities**

| Table | Never leaves | Leaves first, then to the right | Row actions | Kinds declared |
|---|---|---|---|---|
| `ActivitiesDataTable` | Title | Type, Priority, Status, Due date | id | yes |

## List filters

Lists differ in where search and filters sit, when Reset shows, how long a search waits
and whether filters survive opening a record. This series gives them one toolbar and one
way to keep the filters. The rules are in
[List filters](../ui/design_guidelines.md#list-filters).

| Card | Scope | Status |
|---|---|---|
| 1 | Audit, written rules and the lint rule `ui-list-filter`. | Implemented |
| 2 | A shared list controller (filters, search delay, page reset, page address), and `DataTable` owns client-side paging. Proven on `ApiKeysSetup`, `EmailLogsClient` and `Clients`. | Implemented |
| 3 | Settings lists: the screens under [Settings lists](#settings-lists-card-3). | Implemented |
| 4 | Entity lists: the screens under [Entity lists](#entity-lists-card-4) and [Other lists](#other-lists-card-4). | Implemented |
| 5 | The ticket list: one description per filter, from which the count, the chips and the clear actions follow. Every list on the controller has this from card 2. | Implemented |

Cards 3 to 5 lower the `ui-list-filter` ceilings with `npm run lint:ui-chrome:baseline`.

Decided by the operator for every list, 2026-12-28:

- All filters stand in the row, or all of them behind the Filters button. A row that kept
  some would have to guess which ones matter most.
- A filter's name stands inside its control and gives way to the chosen value.
- An on/off filter is a switch in the filter row.
- A group of buttons that filters becomes a dropdown. Counts stand in the texts of its options.
- A search over rows that are already loaded filters on each key.
- A filter that a link sets, such as the ticket in the quarantine queue, shows as a chip that can
  be removed.

The ticket list has 17 filters, described in `ticketListFilters.tsx`. They fit on one line
only in a very wide window, so it mostly shows search in the row and every filter behind the
button. How it uses the shared layer:

- A filter with several values, such as the boards to include and to exclude, gives one chip
  per value (`chips`).
- Each filter reads its value from the ticket filters and writes it back, also the
  conditions of saved links (`where`).
- **The one exception:** `TicketingDashboardContainer` keeps the page address and the loading
  (`address: false` with `kept`). They carry more than filters: `where`, a step in the
  browser's history for each board tab, the filters remembered for the user, and a first page
  that the server sends with the screen.
- "Bundled" stays with the view controls. It gives no chip and does not count as a filter, and
  Reset turns it back on.

### Starting totals for list filters

Recorded on 2026-12-26. 213 of the 2,304 `.tsx` files the lint rules cover render a
`DataTable`. Two lists use the shared toolbar: `TicketingDashboard` and
`QualifiedTicketList`.

| `ui-list-filter` | Occurrences | Files |
|---|---|---|
| Search fields | 61 | 53 |
| "Clear filters" and "Reset" buttons | 34 | 30 |
| Total | 95 | 62 |

A file can hold both kinds, so the files do not add up. The other rules did not change.
The lint baseline lists 406 files.

| Area, by folder | Occurrences | Files |
|---|---|---|
| Settings | 21 | 17 |
| Billing | 18 | 10 |
| Inventory | 14 | 7 |
| Assets | 8 | 5 |
| Clients, contacts, interactions | 6 | 4 |
| Workflows (EE) | 6 | 4 |
| Client portal | 6 | 3 |
| Client and contact ticket tabs | 4 | 2 |
| Email logs, co-managed | 4 | 3 |
| Projects | 3 | 2 |
| Tickets | 3 | 3 |
| Integrations and inbound email | 2 | 2 |

The rule does not see every list. These are in the audit with a count of 0:

- 21 files with a `DataTable` whose filters are only dropdowns, toggles or tabs. The rule
  cannot tell them from the fields of a form.
- 32 screens whose filters are in another file than the table, or that show cards or a
  plain table instead of a `DataTable`.

### Totals after the settings lists

Recorded on 2026-12-28 with `npm run lint:ui-chrome:baseline`.

| `ui-list-filter` | Occurrences | Files |
|---|---|---|
| Before card 3 | 54 | 42 |
| After card 3 | 39 | 29 |

`EntraClientsTab` keeps one: the "Clear filters" button of its empty state, which now calls the
reset of the shared controller.

### Totals after the entity lists

Recorded on 2026-12-29 with `npm run lint:ui-chrome:baseline`.

| Rule | Before card 4 | After card 4 |
|---|---|---|
| `ui-list-filter` | 39 in 29 files | 12 in 10 files |
| `ui-list-spacing` | 1010 | 973 |
| `ui-raw-button` | 614 | 605 |

The 12 that remain are not toolbar controls: the "Clear filters" button of eight empty states,
which calls the reset of the controller, the item picker of `CoManagedPolicyEditors`, and three
searches in `Contracts`, which only tests import.

### Totals after the ticket list

Recorded on 2026-12-29 with `npm run lint:ui-chrome:baseline`.

| Rule | Before card 5 | After card 5 |
|---|---|---|
| `ui-list-filter` | 12 in 10 files | 4 in 2 files |
| `ui-list-spacing` | 973 | 972 |

The rule no longer counts a clear button that calls the reset, or empties the search, of a
`useListController` of the same file. That took out the eight empty states. The four that
remain stay: three searches in `Contracts`, the old contracts screen, and the item picker of
`CoManagedPolicyEditors`.

### What the audit found

113 screens have filters and do not use the shared toolbar.

| Question | Screens |
|---|---|
| Keeps every filter when you open a record and come back | 6: five in the page address, one in user preferences |
| Keeps part of the state: a saved view, one filter, a tab or a folder | 6 |
| Reads a filter from the address but never writes it | 6 |
| Keeps no filter | 95 |
| Has no way to reset | 64 |
| Shows a reset only while a filter is active (on some, for one filter only) | 27 |
| Always shows a reset | 11 |
| Offers a reset only when nothing matches | 8 |
| Has the reset inside a menu, dialog or panel | 3 |

69 of the screens have a text search. It waits 300 ms on 22 of them, 250 ms on four,
500 ms on three and 350 ms on one. The others search on every key press, or when the user
presses Enter or a button.

### Audit

"Filtering" says whether the browser or the server narrows the list. "State kept in" is
where the filters are when the user comes back. "Debounce" is the wait after the last key
press; "–" means none. "Reset" says when a reset shows. "Count" is the number of
`ui-list-filter` occurrences in the file.

#### Settings lists (card 3)

The table shows the screens as the audit found them, and "Status" says what became of them. A
moved screen uses `ListFilterToolbar` and `useListController`, with the filters it had and the
same starting values. The filters are in the page address, except in dialogs and in the delivery
logs of inbound webhooks. A list inside a settings section uses `wide`.

Differences from the usual pattern:

- `MigrationResultsPanel`, `AiUsageSection` and the two Teams logs keep their plain tables, and
  `AiUsageSection` its "Load more".
- `SalesbuildrMappingManager` has an address prefix per tab, so each tab keeps its own filters.
- `EmailTemplates` still starts with the default language of the workspace. Reset shows every
  language, as it did before.
- `UserManagement`, `PermissionsMatrix`, `UserRoleAssignment`, `AdminWebhooksSetup` and
  `SalesbuildrMappingManager` switch between lists. The open one is in the address as well
  (`useAddressView`).
- The columns are unchanged. `DataTable` has no way yet to declare which columns stay, which hide
  first and what kind each one is, so there was nothing to declare.
- The delivery logs of inbound webhooks still show no page after the first ten rows, because the
  table is not told how many rows there are. This was so before.

| Screen | Route | Filters | Position | Filtering | State kept in | Debounce, ms | Reset | Count | Status |
|---|---|---|---|---|---|---|---|---|---|
| `UserManagement` | `/msp/settings/users` | search, status, client (portal users) | search first, actions right; table in `UserList` | client | nowhere | – | none | 0 | moved |
| `ApiKeysSetup` | `/msp/profile`, API keys | search, status, last used, expires | shared toolbar (card 2) | client | page address | 500 | active | 0 | card 2 |
| `AdminApiKeysSetup` | `/msp/security-settings`, API keys | search, status, last used, expires | search first | client | nowhere | 300 | active | 2 | moved |
| `AdminSessionManagement` | `/msp/security-settings`, sessions | search, user, login method, user type, two dates | labelled grid in a panel, search first; not a `DataTable` | client | nowhere | – | active | 0 | moved |
| `UserRoleAssignment` | `/msp/security-settings`, user roles | show inactive (toggle) | card header, right | client | nowhere | – | none | 0 | moved |
| `AdminWebhooksSetup` | `/msp/security-settings`, webhooks | owner (outbound), status (deliveries) | header row, right | server | owner scope read from the URL, never written | – | none | 0 | moved |
| `PermissionsMatrix` | `/msp/security-settings`, permissions | role, resource | own row, left | client; role loads from the server | nowhere | – | none | 0 | moved |
| `PolicyManagement` | `/msp/security-settings`, policies | search, show archived (toggle) | card header, right | server | nowhere | 250 | none | 1 | moved |
| `SsoBulkAssignmentForm` | `/msp/security-settings`, single sign-on | search | above the table, left | server | nowhere | 350 | none | 1 | moved |
| `SecretsManagement` | `/msp/settings/secrets` | search | own row, left | client | nowhere | – | none | 1 | moved |
| `AssetTypesManager` | `/msp/settings/assets` | search | own row, left | client | nowhere | – | none | 1 | moved |
| `BoardsSettings` | `/msp/settings?tab=ticketing`, boards | search | own row, left | client | nowhere | – | none | 1 | moved |
| `CategoriesSettings` | `/msp/settings?tab=ticketing`, categories | board | title row, right | client | nowhere | – | none | 0 | moved |
| `ChecklistTemplatesSettings` | `/msp/settings?tab=ticketing`, checklist templates | client | own row, left | client | nowhere | – | active | 1 | moved |
| `EmailTemplates` | `/msp/settings?tab=notifications` | languages (checkbox menu) | title row, right | client | nowhere | – | inside the menu | 0 | moved |
| `InboundQuarantineQueue` | `/msp/settings/email/quarantine` | mailbox, reason, status, ticket (from a link) | own row, left | server | nowhere | – | ticket only, active | 1 | moved |
| `EmailProviderList` | `/msp/settings/email` | search, provider | own row; cards, not a `DataTable` | client | nowhere | – | none | 0 | moved |
| `AccountingMappingBulkGrid` | `/msp/settings/integrations`, accounting mappings | search, mapping status | search first | client | nowhere | – | none | 1 | moved |
| `Action1IntegrationSettings` | `/msp/settings/integrations`, Action1 | search, mapping status | search first | client | nowhere | – | none | 1 | moved |
| `XcitiumIntegrationSettings` | `/msp/settings/integrations`, Xcitium | search, mapping status | search first | client | nowhere | – | none | 1 | moved |
| `XcitiumDeviceBrowser` | same, device dialog | search, import status | search first, in a dialog | client | nowhere | – | none | 1 | moved |
| `SalesbuildrMappingManager` | `/msp/settings/integrations`, Salesbuildr | search, mapping status | search first | server | nowhere | 300 | none | 1 | moved |
| `EntraClientsTab` | `/msp/settings/integrations`, Entra clients | search, sync state (button group) | search first | client | nowhere | – | empty state only | 2 | moved |
| `EntraHistoryTab` | `/msp/settings/integrations`, Entra history | trigger (button group), two toggles | own row, left | client | nowhere | – | none | 0 | moved |
| `TeamsAuditLogViewer` | `/msp/settings/integrations`, Teams audit log | surface, action (text) | own row; not a `DataTable` | server | nowhere | – | none | 0 | moved |
| `TeamsDeliveryLogViewer` | `/msp/settings/integrations`, Teams deliveries | status, category | own row; not a `DataTable` | server | nowhere | – | none | 0 | moved |
| `MarketplacePricingPoliciesPanel` | `/msp/settings/billing` | show archived (toggle) | own row, left | server | nowhere | – | none | 0 | moved |
| `MigrationResultsPanel` | `/msp/settings/import-export` | entity, action | above the results; not a `DataTable` | server | nowhere | – | none | 0 | moved |
| `AiUsageSection` | `/msp/account` | feature | card header, right; not a `DataTable` | server | nowhere | – | none | 0 | moved |

#### Entity lists (card 4)

Products, services and tax rates open under Billing, so they are here although their files
are in the settings folders.

As above, the table shows the screens as the audit found them. A moved screen has the filters
and the starting values it had, on `ListFilterToolbar` and `useListController`. The filters are in
the page address; a list under a tab, beside another list or inside a record has a prefix there.

What a user sees differently, beside the common pattern:

- **"Apply" and "Search" buttons are gone**: automatic invoices, project deadline, survey
  responses, stock units, workflow runs, run logs, event catalog. A filter applies at once.
- **Groups of buttons are dropdowns** with the counts in the options: AlgaPay collections and
  review queue, workflow runs ("Active workflows"), skipped launches. "Last 24h" and "Last 7d" of
  the runs stand in the period filter. Tabs stay tabs: quotes, asset audits, appointments,
  automatic invoices.
- **Links that filter are chips**: sales orders, returns, the signal of the customer ticket list.
- **Project tasks**: the board, the list and the timeline share one filter row. "Word", "Aa" and
  "Primary" are the switches "Whole word", "Case sensitive" and "Primary assignee only". The view
  switcher, the spacing and the pin stay in the row above.
- **My activities** still remembers the filters for the user. A link with filters wins for that
  visit and is not remembered.
- **The workflow task drawer** lost the activity filters behind its button. The loader ignores
  them, so they never did anything.
- **The maintenance command center** finds its client in the client picker, as every other list, not
  among the clients of the loaded visits. The picker offers inactive clients too.
- **Portal notifications**: the read and unread boxes of the old dialog are gone, because the tabs
  say the same.

Faults the move put right:

- The category filter of the client and contact ticket tabs sends every chosen and every excluded
  category. Before, only the first chosen one reached the server.
- `section=events&eventType=…` opens the workflow events filtered; the list never read it.
- The page buttons of the event catalog load the page asked for, not the one before.
- Sales orders keep the kit of a link after an order changes.
- Choosing a phase or a task keeps the rest of the address of a project page, with the filters and
  the way back to the project list.
- Reset of the project list resets the status too.
- The end date of the survey responses includes that day.

What stays outside the pattern:

- The drawers and dialogs (appointment requests, skipped launches, workflow tasks, stock of a
  location, software of an asset) start clean and leave the address alone. The same holds for a
  run's steps and logs, unless the run has a page of its own.
- Page size of `Contacts` and `ProjectTemplatesList`, layouts, column widths and view modes stay
  preferences.
- The folder tree of the portal documents and the category tree of its knowledge base stay
  navigation beside the list.
- `MaintenanceCommandCenter`, `KitManager` and the others that are not a `DataTable` keep the way
  they show their results.
- The columns are unchanged. `DataTable` has no way yet to declare which columns stay and which
  hide first, so there was nothing to declare.

| Screen | Route | Filters | Position | Filtering | State kept in | Debounce, ms | Reset | Count | Status |
|---|---|---|---|---|---|---|---|---|---|
| `Clients` | `/msp/clients` | search, status, lifecycle, type, tags, saved views | shared toolbar (card 2); table in `ClientsList` | server | page address, saved view included; layout and page size in preferences | 500 | active | 0 | card 2 |
| `Contacts` | `/msp/contacts` | search, tags, clients, status, saved views | search first | server; client in the unpaged variant | saved view id in the URL, filters nowhere; page size in preferences | 300 | active | 2 | moved |
| `ClientContactsList` | `/msp/clients/[id]`, contacts | status, location, invitation, search | search last, after a "Show:" label | status and search on the server, the rest client | nowhere | 300 | none | 1 | moved |
| `ClientSoftwareView` | `/msp/clients/[id]`, software | search | search first, export right | server | nowhere | 300 | none | 1 | moved |
| `MspClientTickets` | `/msp/clients/[id]`, tickets | board, status, priority, assignee, category, search, tags | search sixth of seven | server; tags also client | nowhere | 500 | active | 2 | moved |
| `MspContactTickets` | `/msp/contacts/[id]`, tickets | board, status, priority, assignee, category, search, tags | search sixth of seven | server; tags also client | nowhere | 500 | active | 2 | moved |
| `MspClientAssets` | `/msp/clients/[id]`, assets | asset type | header row | server | nowhere | – | none | 0 | moved |
| `OverallInteractionsFeed` | `/msp/interactions` | search, type, user, client, contact, status, two times | search first, Filters button with a count, panel below | server | nowhere | 300 | always, disabled when idle, in the panel | 2 | moved |
| `InteractionsFeed` | client and contact records | search, type, dates | search first, Filters button opens a dialog; not a `DataTable` | client | nowhere | – | in the dialog | 0 | moved |
| `Projects` | `/msp/projects` | search, status, project status, client, contact, manager, deadline, tags, saved views | search first | client; search ids from the server | URL | 300 | active | 2 | moved |
| `ProjectTemplatesList` | `/msp/projects/templates` | search, category | search first | server | nowhere; page size in preferences | – | none | 1 | moved |
| `AssetDashboardClient` | `/msp/assets` | search, source id, client, status, type, agent status, RMM, group, ownership, custody, holder, overdue, acceptance, audit, saved views | search first, the rest in a second group | server | saved view id in the URL, filters nowhere | 250 | always, disabled when idle | 4 | moved |
| `AssetAuditsList` | `/msp/assets/audits` | client, location, status, started | own row, left | server | nowhere | – | none | 0 | moved |
| `AssetAuditDetail` | `/msp/assets/audits/[id]` | search, result (tabs) | search under the tabs | client | nowhere | – | none | 1 | moved |
| `CheckoutLedger` | `/msp/assets/checkouts` | item kind, holder kind, client, status, acceptance, two dates | own row, left | server | nowhere | – | active | 1 | moved |
| `CustodyQueue` | `/msp/assets/custody` | client, location, holder, purpose, only mine (checkbox) | own row under the tabs | server | nowhere | – | none | 0 | moved |
| `LicensesList` | `/msp/assets/licenses` | search, client | search first | server | nowhere | 300 | none | 1 | moved |
| `SoftwareInventoryTab` | `/msp/assets/[id]`, software | search, category | search first | server | search read from the URL, never written | 300 | none | 1 | moved |
| `AssetSoftwareInventory` | asset drawer | search | section header; not a `DataTable` | server | nowhere | 300 | none | 0 | moved |
| `MaintenanceCommandCenter` | `/msp/assets/maintenance` | search, status, client, asset type, plan type, due dates | search first, "due" fields in a panel; not a `DataTable` | server | nowhere | – | always, in the panel | 0 | moved |
| `AutomaticInvoices` | `/msp/billing?tab=invoicing` | view (tabs), window open, charge type, currency, period, client; history: search | Filters button with a count, client field last; history search in the title row, right | client name, period and history on the server, the rest client | client name in the URL, the rest nowhere | 300 | active, in the popover | 3 | moved |
| `DraftsTab` | `/msp/billing?tab=invoicing`, drafts | search | own row, left | server | nowhere | 300 | none | 1 | moved |
| `FinalizedTab` | `/msp/billing?tab=invoicing`, finalized | search | own row, left | server | nowhere | 300 | none | 1 | moved |
| `BillingCycles` | `/msp/billing?tab=billing-cycles` | search, period | card header, search first, "Search" button applies the period | server | nowhere | 300 | none | 1 | moved |
| `UsageTracking` | `/msp/billing?tab=usage-tracking` | client, service, period (from a link) | own row, left | server | service and period can come from a link | – | always; client and period also have their own clear | 3 | moved |
| `ContractLinesOverview` | `/msp/billing?tab=contract-lines` | search, type | search first | client | nowhere | – | active | 2 | moved |
| `ClientContractsTab` | `/msp/billing?tab=client-contracts` | contracts: search; renewals: window, search | search left; the renewal window sits in the section title row, right | client | nowhere | – | none | 2 | moved |
| `TemplatesTab` | `/msp/billing?tab=contract-templates` | search | search left, actions right | client | nowhere | – | none | 1 | moved |
| `QuotesTab` | `/msp/billing?tab=quotes` | status (tabs), client | own row, left | client | status tab in the URL, client nowhere | – | none | 0 | moved |
| `QuoteApprovalDashboard` | `/msp/quote-approvals` | status | own row, left | server | nowhere | – | none | 0 | moved |
| `CreditsTable` | `/msp/billing/credits` | client, status | own row, left | server | client read from the URL, never written | – | client only, active | 1 | moved |
| `ProductsManager` | `/msp/billing?tab=products` | search, active, category, type | search first | server | nowhere | 300 | none | 1 | moved |
| `ServiceCatalogManager` | `/msp/billing?tab=service-catalog` | search, type, billing method | search first, actions right | server | nowhere | 300 | empty state only | 2 | moved |
| `TaxRegionsAndRates` | `/msp/billing?tab=tax-rates` | search | own row, left | client | nowhere | – | none | 1 | moved |
| `MarketplaceBillingIssueQueueTab` | `/msp/billing?tab=marketplace-issues` | search, status, severity | search first; not a `DataTable` | search client, the rest server | nowhere | – | none | 0 | moved |
| `AlgaPayCollectionsPanel` | `/msp/billing?tab=payments`, collections | status (button group with counts) | above the list; not a `DataTable` | client | nowhere | – | none | 0 | moved |
| `AlgaPayReviewQueuePanel` | `/msp/billing?tab=payments`, review queue | kind | card header; not a `DataTable` | client | nowhere | – | none | 0 | moved |
| `StockOverview` | `/msp/inventory/stock` | search, needs attention (toggle button) | search first | client | "needs attention" read from the URL, never written | – | empty state only | 2 | moved |
| `StockUnitsManager` | `/msp/inventory/units` | search by, status, client, search | search last, applied with Enter or a button | search server, the rest client | nowhere | – | empty state only | 2 | moved |
| `StockLocationsManager` | `/msp/inventory/locations` | search, show inactive (toggle); stock dialog: search | search first | client | nowhere | – | empty state only | 3 | moved |
| `LoanersManager` | `/msp/inventory/loaners` | overdue, search | search last | client | nowhere | – | empty state only | 2 | moved |
| `PurchaseOrdersManager` | `/msp/inventory/purchase-orders` | search, status, vendor | search first | client | status read from the URL, never written | – | empty state only | 2 | moved |
| `SalesOrdersManager` | `/msp/inventory/sales-orders` | "ready to invoice" and service, both from a link | banner above the table with a clear link | client | URL | – | active, in the banner | 2 | moved |
| `RmaManager` | `/msp/inventory/rma` | status, from a link | banner above the table with a clear link | client | URL | – | active, in the banner | 1 | moved |
| `VendorBillsManager` | `/msp/inventory/vendor-bills` | status | own row, left | client | nowhere | – | none | 0 | moved |
| `KitManager` | `/msp/inventory/kits` | search, status | search first, above a side list; not a `DataTable` | client | nowhere | – | none | 0 | moved |

#### Other lists (card 4)

These 38 screens are outside the areas the series named at first. Card 4 took them all, except
the two that stand in a side pane.

| Screen | Route | Filters | Position | Filtering | State kept in | Debounce, ms | Reset | Count | Status |
|---|---|---|---|---|---|---|---|---|---|
| `CannedResponsesPage` | `/msp/tickets/canned-responses` | search, category, show inactive (toggle) | search first; the toggle is in the page header | server | nowhere | 250 | none | 1 | moved |
| `TicketTemplatesPage` | `/msp/tickets/templates` | client, show inactive (toggle) | own row, left | server | nowhere | – | client only, active | 1 | moved |
| `RecurringTicketsPage` | `/msp/tickets/recurring` | status | own row, left | server | nowhere | – | none | 0 | moved |
| `RecurringHistorySection` | `/msp/tickets/recurring`, history | status, client | section, left | server | nowhere | – | none | 0 | moved |
| `TicketActivityTimeline` | `/msp/tickets/[id]`, activity | entry type, event type, source, actor type | own row; reset right | client | nowhere | – | always, disabled when idle | 1 | moved |
| `CoManagedOverview` | `/msp/co-managed` | search | section title row, right | server | nowhere | – | none | 1 | moved |
| `CoManagedProjectTaskQueue` | `/msp/co-management/tasks` | assigned to | own row, left | server | nowhere | – | none | 0 | moved |
| `EmailLogsClient` | `/msp/email-logs` | search by recipient, ticket, status, two dates | shared toolbar (card 2) | server | page address | 500 | active | 0 | card 2 |
| `ServiceRequestsManagementPage` | `/msp/service-requests` | show archived (toggle) | own row, left | client | nowhere | – | none | 0 | moved |
| `WorkflowList` | `/msp/workflow-editor` | search, status, trigger | search first | server | URL | 300 | empty state only | 2 | moved |
| `Schedules` | `/msp/workflow-control?section=schedules` | search, workflow, trigger, status | search first | server | URL | – | none | 1 | moved |
| `EventsCatalogV2` | `/msp/workflow-control?section=event-catalog` | search, category, status, source, sort | search first, with an "Apply" button; not a `DataTable` | server | nowhere; view mode in browser storage | – | always | 0 | moved |
| `WorkflowEventList` | `/msp/workflow-control?section=events` | event name, correlation key, status, two dates | two search fields first | server | nowhere | 300 | active | 2 | moved |
| `WorkflowRunList` | `/msp/workflow-control?section=runs` | search, status, workflow, version, two dates, sort | search first, with an "Apply filters" button; not a `DataTable` | server | nowhere | – | always | 0 | moved |
| `WorkflowDeadLetterQueue` | `/msp/workflow-control?section=dead-letter` | minimum retries | own row; not a `DataTable` | server | nowhere | – | none | 0 | moved |
| `WorkflowLaunchSkipsDrawer` | workflow drawer, skipped launches | time window, reason | in a drawer | server | nowhere | – | none | 0 | moved |
| `WorkflowRunDetailsPanel` | workflow run | steps: status, type, collapse (toggle); logs: search, level | steps in the card, logs with an "Apply" button | steps client, logs server | nowhere | – | always (logs) | 1 | moved |
| `PostsQueue` | `/msp/marketing/posts` | status, channel, campaign, two dates | own row, left | server | nowhere | – | none | 0 | moved |
| `CredentialsScreen` | `/msp/credentials` | search, client, source | search first; not a `DataTable` | client | nowhere | – | client only, active | 0 | moved |
| `CredentialAuditScreen` | `/msp/credentials/audit` | operation (checkboxes), user, client, dates | filter card, reset in its header; not a `DataTable` | server | nowhere | – | active | 0 | moved |
| `DocumentFilters` | `/msp/documents` | search, type, entity, uploaded by, visibility, two dates, sort | side pane that collapses; not a `DataTable` | server | folder in the URL, filters nowhere; pane state in preferences | – | always | 0 | open |
| `HuduDocumentsTab` | `/msp/documents`, Hudu | search | header row; not a `DataTable` | server | nowhere | 300 | none | 0 | moved |
| `KBArticleFilters` | `/msp/knowledge-base` | search, status, audience, type, category, client, tags | side pane; not a `DataTable` | server | nowhere | – | active | 0 | open |
| `ActivitiesTableFilters` | `/msp/user-activities` | types, show closed, search, client, priority, opportunities, board, status, project, tags, two date ranges | always-open panel, search in its second row; table in `ActivitiesDataTable` | server | preferences | – | always; client and dates also have their own clear | 0 | moved |
| `NotificationInlineFilters` | `/msp/user-activities`, notifications | category, dates | own row; not a `DataTable` | server | nowhere | – | active | 0 | moved |
| `WorkflowTaskListDrawer` | `/msp/user-activities`, workflow tasks drawer | search, the activity filters, sort | search first, Filters button opens the panel; not a `DataTable` | search client, the rest server | nowhere | – | in the panel | 0 | moved |
| `ResponseFilters` | `/msp/surveys/responses` | template, technician, client, dates | own row with an "Apply" button; not a `DataTable` | server | nowhere | – | always | 0 | moved |
| `AppointmentRequestsPanel` | `/msp/schedule`, requests drawer | status | in a drawer; not a `DataTable` | client | nowhere | – | none | 0 | moved |
| `ProjectDetail` | `/msp/projects/[id]`, tasks | search, tags, assignee, priority, type | own row, repeated for list and board views; not a `DataTable` | client | nowhere | – | search only, active | 0 | moved |
| `TicketList` | `/client-portal/tickets` | status, response state, priority, category, search | search last | status on the server, the rest client after the fetch | nowhere | 500 | active | 2 | moved |
| `ProjectsOverviewPage` | `/client-portal/projects` | search, status | search first | server | nowhere | – | active | 2 | moved |
| `ClientDevicesPage` | `/client-portal/devices` | search, type, status | search first | server | nowhere | 250 | active | 2 | moved |
| `ClientCheckoutLedgerPage` | `/client-portal/checkouts` | status, item kind | own row, left | server | nowhere | – | none | 0 | moved |
| `AppointmentsPage` | `/client-portal/appointments` | status (tabs with counts) | card header, left | server and client | nowhere | – | none | 0 | moved |
| `UserManagementSettings` | `/client-portal/client-settings`, users | search | search left, action right | client | nowhere | – | none | 1 | moved |
| `ClientDocumentsPage` | `/client-portal/documents` | search, folder | header row; not a `DataTable` | server | nowhere | – | none | 0 | moved |
| `ClientKBPage` | `/client-portal/knowledge-base` | search, tags, category | header row; not a `DataTable` | server | nowhere | – | none | 0 | moved |
| `ClientNotificationsList` | `/client-portal/profile`, notifications | category, priority, dates | Filters button opens a dialog; not a `DataTable` | server | nowhere | – | active | 0 | moved |

#### Left out, and why

| Screen | Why it stays | Count |
|---|---|---|
| `Contracts` | Three searches in a component that only tests import; `ClientContractsTab` and `TemplatesTab` replaced it. Delete it rather than migrate it. | 3 |
| `CoManagedPolicyEditors` | The search picks items to add; it does not filter the table. | 1 |
| `DocumentFilters`, `KBArticleFilters` | **Open.** The filters stand in a side pane, not above the list. Whether that pane stays needs a decision first. | 0 |
| Metrics dialog of `EventsCatalogV2` | From and to of a chart, with its own refresh: parameters of a report, not filters of a list. | 0 |
| `PhaseTaskImportDialog`, `PriceBookImportDialog` | "Which rows" dropdown over an import preview, one step of a dialog. | 0 |
| `ContractReports`, `ProfitabilityReport`, `SpendByBillingProfileReport`, `GhostUsageReport`, `MarginReport`, `WriteOffsReport`, `OpportunityForecastView`, `HoursByServiceTab`, `UsageMetricsTab` | Report parameters (period, currency, board): a report always has them, so there is nothing to reset to. | 0 |
| `SurveyAnalyticsView` | A report too, but it shared its filter bar with `SurveyResponsesView`, so both moved. | 0 |
| `WorkItemListPanel` | The narrow panel that work items are dragged from, not a list page. | 0 |
| `AttentionStream`, `ClientTimelinePanel` | Category buttons on a dashboard card. | 0 |
| `ReportsHub`, `SearchPageClient` | A catalogue of cards, and the search page itself. | 0 |

### Counted controls that are not toolbar controls

Nine of the first 95 occurrences are not part of a toolbar.

| Control | Count | Where | Now |
|---|---|---|---|
| "Clear filters" inside the message shown when nothing matches | 8 | `WorkflowList`, `LoanersManager`, `PurchaseOrdersManager`, `StockLocationsManager`, `StockOverview`, `StockUnitsManager`, `EntraClientsTab`, `ServiceCatalogManager` | Not counted since card 5: they clear the list controller of the same file. "Clear search" of `StockLocationsManager` empties only the search and leaves "Show inactive" on. |
| Search that picks items to add | 1 | `CoManagedPolicyEditors` | Counted. The rule cannot tell it apart, and a ceiling costs nothing while the file does not change. |

The searches in the device dialog of `XcitiumDeviceBrowser` and the stock dialog of
`StockLocationsManager` do filter a table, so they count as toolbar controls.

## List view control

Lists with saved views had two buttons for one question, how the list looks. Columns were picked in
three ways and moved in two. One control, `ListViewMenu`, replaces them. The rules are in
[List view control](../ui/design_guidelines.md#list-view-control).

### Decided for the list view control

By the operator on 2026-12-29 and 2026-12-30:

- One button for saved views, columns and density.
- "Side by side", chosen from three options on real screens, with the icon of the ticket list's old
  "View" button.
- The projects list gets the button with saved views only. The view controls of a project's page
  move into the same button: "Not projects list, that should go to project view, they have spacing
  controls, pin headers, all those view controls."
- A project's page gets no saved views: "No, just the current buttons and remembering user's
  preference - the current".
- On a project's page the search, the filters, the view button and the view switcher share one row, in
  that order. The menu that hides Kanban status columns moves into the panel, beside the other
  settings, with the checkboxes the lists use.
- The column that names the record can't be hidden, the checkbox and row menu columns stay at the
  ends, and a saved view is never rewritten.

Pictures of the chosen option are in Mission Control:
`~/Library/Application Support/mission-control/cards/10f92dc5-3f4a-4b0e-9b92-5e05ba30f260-artifacts/option-3-reference/`.

### Decided for User activities

By the operator on 2026-12-30, for the card that gave this screen saved views and columns:

- What a visit opens with: a link, then filters left changed, then "My start view", then the page as
  it was left. The rule is in
  [A list that remembers its filters](../ui/design_guidelines.md#a-list-that-remembers-its-filters).
- Saved views need the permission to read the user schedule. A role without it keeps the page and
  the columns.
- Client, Assignee, "Board / project" and Created can be added and start hidden. Client and Created
  can be sorted.
- The client filter takes several clients: "client picker there should accept multiple selection
  (already works on tickets list)".
- Items without a client are hidden while a client is chosen, marketing reminders included.
- Columns and sort without a saved view last until the page is left.
- The start view is called "My start view", as in every list: "let's use shared button".
- On every list the column that names the record moves like the others, but still can't be hidden:
  "let's allow to reorder the title column, just not allow to hide it. some users want client
  column to be first".

### Audit of view controls

"Before" is `main` on 2026-12-30.

| Screen | Before | Stored in | Now |
|---|---|---|---|
| Tickets (`TicketingDashboard`) | View picker, then "View": columns moved by mouse only, density, defaults | Saved view; board: `boards.list_view_settings`; everyone: `ticket_display_settings.list` | Views, columns, density, defaults |
| Clients (`Clients`) | "Columns" with up and down buttons, then view picker | Saved view | Views, columns. The card view has no columns |
| Contacts (`Contacts`) | Same as clients | Saved view | Views, columns |
| Assets (`AssetDashboardClient`) | "Columns" without reordering, then view picker | Saved view | Views, columns |
| Projects list (`Projects`) | View picker | Saved view | Views |
| User activities (`ActivitiesTableFilters`) | None | Saved view; last applied view: `activitiesAppliedListView` | Views; columns in the flat table, not in the groups or the cards |
| Project page, Kanban (`ProjectDetail`) | Loose zoom, pin header and sticky status names | `project_kanban_zoom_level`, `project_header_pinned`, `project_kanban_sticky_status_names` | Column width, display |
| Project page, List | Loose spacing and pin header | `project_list_density_level`, `project_header_pinned` | Density, display |
| Project page, Timeline (`ProjectGanttView`) | Loose pin header; scale and "Display options" in the chart toolbar | `project_gantt_settings`, `project_header_pinned` | Scale, display |
| Project page, Kanban status columns | "Columns" popover over the board | `project_kanban_hidden_statuses:<project>` | Columns, without reordering |
| Project page, phases panel | A handle on the edge of the panel | `project_phases_panel_visible` | Unchanged: not a view control |
| Project template (`TemplateEditor`) | Loose zoom, pin header and sticky status names | Preferences | Unchanged, open |
| Bucket usage report (`ContractReports`) | "Columns" with checkboxes and reset | A preference | Unchanged, open |

The timeline's scale and display options moved too. Otherwise its toolbar would keep a second view
button beside the shared one. "Today", the legend and export act on the chart and stay there.

The task list of a project gets no column checkboxes (operator, 2026-12-30): width decides which
columns show. It has the hidden-columns button of the shared table instead of its own row.

### Open for the list view control

| Question | Proposal |
|---|---|
| Project templates show the same loose controls | Give the template editor the project page's panel |

Long tables people work in daily that have neither saved views nor a choice of columns:

| Area | Lists |
|---|---|
| Billing | `QuotesTab`, `DraftsTab`, `FinalizedTab`, `AutomaticInvoices`, `ClientContractsTab`, `ContractLinesOverview`, `CreditsTable`, `ServiceCatalogManager`, `ProductsManager` |
| Time and activities | `TimePeriodList`, `ManagerApprovalDashboard`, `OverallInteractionsFeed` |
| Inventory and assets | `PurchaseOrdersManager`, `SalesOrdersManager`, `CheckoutLedger`, `LicensesList` |
| Tickets on a record | `MspClientTickets`, `MspContactTickets` |
| Administration | `EmailLogsClient`, `WorkflowRunList` |

### Totals for the list view control

`ui-list-view-control` counts a menu button about columns, a menu button that says only "View", and
every `ViewDensityControl`.

| File | Before | After | What is left |
|---|---|---|---|
| `TicketViewMenu` | 2 | – | Deleted |
| `ListColumnChooser` | 1 | – | Deleted |
| `AssetDashboardClient` | 1 | 0 | |
| `ProjectDetail` | 2 | 0 | |
| `KanbanZoomControl` | 1 | 1 | Used by the template editor |
| `ContractReports` | 1 | 1 | The bucket usage report |
| **Total** | **8 in 6 files** | **2 in 2 files** | |

The rule can't see a button whose text comes from a prop or from another file.

### Saved views and settings

Nothing stored changes shape or place. `storedDocuments.test.ts` opens views and ticket defaults as
`main` stored them and compares the result with what `main` made of them. Two asset views open
differently, on purpose: one that hides the checkbox or name column, and one that has a column after
the row menu. The card's test database had 0 saved asset views, so 0 of that kind. Production was not
counted.

### What people see change

- **Every list with saved views:** one button with the name of the view. The dot also shows with no
  view applied. "Save changes" and "Discard changes" show only when there is something to save or
  discard.
- **Wording:** "My default" is now "My start view". "Tenant default" is now "Default for everyone".
- **Board settings, "Saved view" box:** the same words as in the panel. The help text names the view
  button and "Save as this board's default" instead of the "View" menu, and the button says "Reset this
  board to the default for everyone".
- **Tickets:** columns also move by keyboard. Title is listed as always shown,
  and it can be moved.
- **Clients and contacts:** a handle replaces the up and down buttons.
- **Assets:** columns can be moved. The checkbox, name and row menu always show. The panel uses the
  names in the table's header, so they are translated.
- **Project page:** zoom, spacing, pin header, sticky status names, and the timeline's scale and
  display options are in the panel. The pin and the sticky names are checkboxes with a text now, not
  bare icons. The view switcher stands in the filter row, after the view button.
- **Kanban status columns:** the eye button over the board is gone. The panel lists the columns with
  checkboxes, hidden ones below. A dot on the view button replaces the number of hidden columns.
  "Show all" is gone from the menu; the board still offers it when every column is hidden.
- **Every list with its filters behind the Filters button:** Reset takes room only while it shows, and
  search narrows to 150 px before the view controls go to a second line (260 px before).

## Dialogs and forms

Every dialog and form lays out its own fields, required marks, messages and buttons. This
series gives them one look and the shared pieces that draw it. The rules are in
[Dialogs and forms](../ui/design_guidelines.md#dialogs-and-forms), the reasons in the
[leverage ledger](./leverage-ledger.md) (`form-field-frame`, `dialog-footer-actions`).

| Card | Scope | Status |
|---|---|---|
| 1 | Audit, written rules, seven lint rules and a label check. | Implemented |
| 2 | The shared pieces `FormField`, `Form`, `FormSection` and the editor's look in a field; a far-left place in `FormActions`. Proven on five dialogs: `QuickAddCategory`, `ContractDialog`, `SecretDialog`, `QuickAddTicket` and `QuickAddInteraction`. | Implemented |
| 3 | Create and edit dialogs: the forms under [Create and edit dialogs](#create-and-edit-dialogs-card-3). | Migrated across all packages. [Current counts and remaining browser checks](#card-3-implementation-and-verification) |
| 4 | Full-page and settings forms: the forms under [Full-page and settings forms](#full-page-and-settings-forms-card-4). | – |

Cards 2 to 4 lower the ceilings with `npm run lint:ui-chrome:baseline` and
`node tools/i18n/check-chrome-labels.cjs --write-baseline`.

### Decided for dialogs and forms

By the operator on 2026-12-29, from five designs on four real screens. She chose "Settings
layout":

- The title and one sentence of a section stand at the left, its fields at the right.
- A star in the accent colour stands before the label of a required field.
- Help stands behind an info icon.
- An error stands under its field and appears when the person leaves the field.
- The editor's toolbar shows under the text while the person types.
- Extra buttons stand at the far left of the button row.
- A dialog with only Close has just the X.

She added:

- After a failed save a red box says how many fields need attention and links to each one.
- The box is pinned, under the dialog's title or under the heading row of a page. On the contract
  dialog of today, a person who forgot the start date had to know to scroll up to see why Save
  did nothing. `Form` pins the box itself.
- A dialog with sections is wide enough for the two columns. Widths are steps, not a number for each
  dialog.

Decided on 2026-12-31:

- Small is 448 px for a question or up to three short controls. Ordinary is 768 px
  for a form or a list of records. Sections use 1,024 px. A shared delete prompt
  chooses between small and ordinary according to the records it displays.
- A dialog uses the title bar for its name. A short form needs no second heading.
- "Create ticket", "Add category" and other names for saving a record become "Save" or "Save
  changes". A button that does something else, such as Send, Import or Convert, keeps its name and
  stands where Save stands. "Create + View ticket" is "Save and open", at the far left.
- A field that depends on another choice appears and disappears with it, as before. It is not
  replaced by a disabled field with a hint. The box names only the fields on the form at that moment.
- Save can be pressed while a field is empty or wrong. It is off only while a save runs.
- The drag handle and the plus sign of the editor are gone in the fields of a form. They stay in
  ticket comments, in the description on the ticket page and in documents.
- `TextArea` and a labelled `CustomSelect` lose their 12 px gap underneath only where a form moves
  to `FormField`. About 250 fields in 180 files still have it. Cards 3 and 4 remove it form by form.

Decided before: Cancel at the left of the primary button, "Save" and "Save changes", titles with
"New", "Edit" and "Add", sentence case, one set of sizes with 34 px controls, product pickers for
dates and times, and the editor's look in the shared editor.

Two decisions concern the checks. `ui-error-text` counts every hand-coloured message, also those
about a whole form. Typed stars are held at today's count, on screens and in the English texts.
The `compact` prop of `TextEditor` in PR #5104 is not counted.

**Reference pictures** for cards 2 to 4 are in Mission Control, in the artifacts of card 1:
`~/Library/Application Support/mission-control/cards/650a70f8-37b0-4fac-a0eb-d2e37f3269b1-artifacts/`.

| Screen | Clean | After a failed save |
|---|---|---|
| New client, a dialog with sections | `new-client-clean.png` | `new-client-failed.png`, scrolled: `new-client-failed-scrolled.png` |
| Quick add ticket, a dialog without sections | `quick-add-ticket-clean.png` | `quick-add-ticket-failed.png` |
| Edit contract, a long dialog with sections | `edit-contract-clean.png` | `edit-contract-failed.png` |
| New quote, a form on a page | `new-quote-clean.png` | `new-quote-failed.png`, scrolled: `new-quote-failed-scrolled.png` |

They show a sketch. The strip of links at the top of each picture is not part of the design.

### Open for dialogs and forms

| Question | Forms | Proposal |
|---|---|---|
| Do wizards and delete confirmations join `FormActions`? | 18 and 31 footers | No. Back and Next, or Delete, are not a Save and Cancel pair. They keep their buttons, at today's count |
| What heads a drawer? | 28 headings | Hold them at today's count until there is a shared drawer header |
| Does the help of a settings field move behind the icon too? | Every `SettingsField` with `help` | Yes, with card 4 |

### Starting totals for dialogs and forms

Recorded on 2026-12-29 on `main` at bcba4216f1, over the 2,336 `.tsx` files the lint rules cover.

| Rule | Occurrences | Files |
|---|---|---|
| `ui-raw-label` | 724 | 184 |
| `ui-error-text` | 439 | 278 |
| `ui-dialog-footer` | 351 | 278 |
| `ui-dialog-heading` | 178 | 79 |
| `ui-required-mark` | 66 | 33 |
| `ui-native-date` | 25 | 15 |
| `ui-editor-look` | 5 | 4 |

The label check finds 174 English texts that end in "*", in 19 namespaces.

After card 2, compared with `main` just before it:

| Rule | Before | After |
|---|---|---|
| `ui-raw-label` | 723 | 703 |
| `ui-error-text` | 435 | 432 |
| `ui-dialog-footer` | 351 | 346 |
| `ui-dialog-heading` | 178 | 176 |
| `ui-required-mark` | 66 | 63 |
| `ui-raw-button` | 585 | 582 |
| English texts that end in "*" | 174 | 160 |

`ui-native-date` (25) and `ui-editor-look` (6) did not change.

`ui-settings-group` gave its headings inside dialogs to `ui-dialog-heading`, so it went from 226
in 79 files to 211 in 75. The other rules did not change. The lint baseline lists 888 files, 485
before.

| Area, by folder | Error texts | Typed stars | Footers | Headings | Raw labels | Browser dates | Editor classes |
|---|---|---|---|---|---|---|---|
| Billing | 66 | 18 | 69 | 58 | 202 | 14 | 0 |
| Enterprise screens in `ee/server` | 80 | 6 | 36 | 7 | 86 | 8 | 1 |
| Projects | 7 | 1 | 33 | 17 | 102 | 0 | 0 |
| Assets | 9 | 0 | 27 | 3 | 88 | 1 | 2 |
| Clients, contacts, interactions | 39 | 3 | 15 | 11 | 41 | 0 | 0 |
| Tickets | 19 | 4 | 35 | 21 | 27 | 0 | 2 |
| Settings in `server` | 19 | 6 | 18 | 19 | 26 | 1 | 0 |
| Client portal | 35 | 3 | 13 | 4 | 26 | 0 | 0 |
| Other screens in `server` | 34 | 2 | 9 | 4 | 14 | 1 | 0 |
| Documents | 14 | 0 | 7 | 3 | 34 | 0 | 0 |
| Inventory | 6 | 0 | 28 | 1 | 19 | 0 | 0 |
| Integrations and inbound email | 28 | 0 | 12 | 1 | 12 | 0 | 0 |
| Scheduling and time | 14 | 3 | 6 | 14 | 15 | 0 | 0 |
| Workflows (EE package) | 9 | 6 | 8 | 0 | 9 | 0 | 0 |
| Other packages | 60 | 14 | 35 | 15 | 23 | 0 | 0 |

**What the rules cannot see**

- An error under another name. About 180 red texts are not counted. Most of them show a
  state; in a sample of 30, five were error messages.
- A heading in a component of another file that the dialog draws. Card 3 finds these under
  [Forms drawn inside a dialog of another file](#forms-drawn-inside-a-dialog-of-another-file).
- A section that folds open with a button instead of a heading, as in `QuickAddClient`.
- A footer that comes from a prop, an import or a function call. The audit calls it "other file".
- 153 files with a counted element are not in the audit, because they are not forms: lists,
  panels and pages with an error text or a stray label. The baseline lists them.

Of 54 counted error texts in a sample, 22 belonged to a field, 28 to a form, a load or an action,
and 4 headed a list of errors. None was something else. All 26 sampled button rows were footers.
Of the raw labels, 187 name their control with `htmlFor` and about 140 wrap it. The rest are tied
to nothing.

### What the form audit found

592 forms.

| Labels are drawn by | Labels |
|---|---|
| `Label` | 1,562 |
| The `label` prop of the control | 875 |
| `<label>` | 688 |

| Required is marked by | Fields |
|---|---|
| A star typed into the text or the translation | 323 |
| `required` on the control or on `Label` | 234 |
| A star typed into JSX | 60 |

| A failed check shows | Forms |
|---|---|
| In a box, alone or with one of the others | 326 |
| Only in a toast | 117 |
| Under the field | 66 |
| As a red border and no text at the field | 49 |
| Nothing | 118 |

A form can be in two of these rows. A check runs on Save in 281 forms. In 168 only the server
refuses. 19 check while the person types, and 9 when the person leaves a field. 227 turn Save off.

| Dialog footers | Footers |
|---|---|
| Cancel and a named action | 160 |
| Cancel and Save or Update | 96 |
| Only Close | 40 |
| `FormActions` | 38 |
| Delete, archive, disconnect | 31 |
| Wizard: Back, Next | 18 |
| Drawn in another file | 7 |

Cancel comes last in 4 of them and between two other buttons in 6. 53 dialogs have no button row
in their file.

| A dialog title starts with | Titles | Rule |
|---|---|---|
| Edit | 79 | Stays |
| Add | 60 | "New", except where something that exists is attached. 13 say "Add new" |
| Create | 31 | "New" |
| New | 20 | Stays |

| Dialog width in px | Dialogs |
|---|---|
| 384 to 512 | 95 |
| 550 to 672 | 50 |
| 768, the ordinary step | 239 |
| 896 | 29 |
| 1,024, the step with sections | 7 |
| 1,152 and more | 5 |

One narrower dialog is 320 px. 50 dialog files have headings. 45 of them are narrower than
1,024 px, so they need the wider step when they get sections.

### Section headings in dialogs

By element and text size: 132 in dialogs, 28 in drawers, 18 in alerts.

| Element | Count | Text size |
|---|---|---|
| `<h3>` | 89 | `lg` 45, `sm` 27, `base` 10, `3xl` 1, not set 6 |
| `<h4>` | 54 | `sm` 28, `xs` 2, not set 24 |
| `<h2>` | 21 | `lg` 11, `xl` 6, `2xl` 4 |
| `DialogTitle` | 7 | not set |
| `<h5>` | 4 | `sm` 3, not set 1 |
| `<h1>` | 1 | `xl` |
| `CardHeader`, `CardTitle` | 1 each | not set |

### Rich text fields

The text of `TextEditor` starts 70 px from the edge of the field: 16 px of padding around the paper
and 54 px inside the editor. The text of an `Input` starts at 12 px. No form changes that padding,
so the text is 58 px too far to the right in every form below that has not moved. Inside a
`FormField` it starts at 12 px too.

| Form | Field | Card |
|---|---|---|
| `QuickAddTicket` | Description | Done in 2 |
| `QuickAddInteraction` | Notes | Done in 2 |
| `TaskForm` | Description | 3 |
| `TemplateTaskForm` | Description | 3 |
| `TicketResolutionDialog` | Resolution | 3 |
| `TemplateTasksStep` | Description of a task | 4 |
| `TicketTemplateEditor` | Description | 4 |
| `CannedResponseEditor` | Response text | 4 |
| `QuoteForm` | Terms and conditions | 4 |
| `ClientAddTicket`, client portal | Description | 3 |

The editor also stands outside a form: in comments (`TaskComment`, `TaskCommentForm`,
`TicketConversation`, `CommentItem`, `BentoTimelineTile`), in notes (`AssetNotesPanel`,
`ClientNotesPanel`, `ContactNotesPanel`), in a description edited in place (`TicketInfo`,
`BentoHero`, `ActivityDetailViewerDrawer`) and in documents (`Documents`, `DocumentCard`,
`TaskDocumentsSimple`, the shared document page).

Five files reach into the editor, all outside forms. They stay:

| File | Classes | Why it stays |
|---|---|---|
| `CommentItem` | 1 | A comment that is read, in `RichTextViewer`. The viewer keeps the 54 px of the editor |
| `ConversationMessageBody` | 1 | Same |
| `BentoHero` | 1 | Same, for the ticket's description |
| `AssetNotesPanel` | 2 | Notes in a tile of the asset page, not in a form |
| `WorkflowComposeTextDocumentEditor` | 1 | A minimum height. It draws its own editor, not `TextEditor` |

The first four go when the viewer gets a look for record pages.

### How to read the audit

- **Names** leave out `src/components`. `billing: tax/TaxComponentEditor` is in
  `packages/billing/src/components/tax`, `ee:` is `ee/server`, `ee workflows:` is
  `ee/packages/workflows`. † marks a file that also has fields outside its dialogs. Those belong to
  card 4.
- **Title** is the English title of today. "…" stands for a value, "/" for a title that depends on
  the mode, ";" for the next dialog in the file. "(from data)" is a title from a variable.
- **Labels** counts the `label` prop, `Label` and `<label>`.
- **Required** counts `required`, a star typed into JSX, and a star in the text.
- **Validation** says where a message shows, with the number of places in the code, and after ";"
  when: on leaving the field, while typing, on Save, or from the server only. "parent" is a check in
  the component around it. "Save off" is a button that stays disabled.
- **Footer** names the buttons and where they stand: in the sticky footer or in the body.
- **Other fields** names rich text, date and number fields. Number fields have
  [their own rules](../ui/design_guidelines.md#number-fields). This audit gives them no count.
- **Count** is what the lint rules count: label, star, err(or text), foot(er), head(ing), date,
  editor.

### Create and edit dialogs (card 3)

#### Card 3 implementation and verification

The first columns below preserve the original audit. The last column records the current
implementation in source order, one line per dialog. **Changed** means this card edited
the file. **Existing** includes the reference forms from card 2 and untouched components.
**Form**, **fields** and **actions** indicate shared components. **Controls** means the
dialog contains inputs without a local field wrapper. A child can supply its own form or
buttons. **Guard** flags an explicit condition on the primary action, including permission,
loading and prerequisite checks. **Label** and **heading** flag remaining markup for review.
These are source counts. A row can cover a form, an import step, a table or a preview.

| Area | Dialogs | Small | Ordinary | Sections | Custom width | Audit files edited |
|---|---:|---:|---:|---:|---:|---:|
| Billing | 87 | 12 | 62 | 7 | 6 | 78 of 78 |
| Tickets | 39 | 12 | 25 | 2 | 0 | 29 of 34 |
| Clients | 20 | 3 | 11 | 5 | 1 | 17 of 22 |
| Projects | 38 | 10 | 25 | 2 | 1 | 31 of 34 |
| Assets | 35 | 15 | 20 | 0 | 0 | 28 of 32 |
| Inventory | 33 | 0 | 31 | 0 | 2 | 20 of 20 |
| Scheduling | 11 | 3 | 7 | 1 | 0 | 10 of 10 |
| Other | 190 | 21 | 141 | 5 | 23 | 125 of 153 |
| Total | 453 | 76 | 322 | 22 | 33 | 338 of 383 |

The scan found 453 shared dialog tags in 359 application files, including
the additional rows below. It excludes tests, UI kit examples, the shared implementations
and the separate agreement dialog component. Each scanned tag supplies a title.
The table counts Entra remap and unmap at their initial small width. Both expand
to ordinary width for affected contacts. The shared New status dialog used by six
project and template callers is tracked separately below.
The count includes the two alternatives in pricing schedules. A new schedule with no
eligible line shows a notice alone. The other path renders the editor.
287 contain a `Form` directly. 38 contain an input with no direct `Form`.
The remaining raw labels and body headings include group labels, list entries, previews
and import steps. A field that depends on a choice still mounts only when applicable.
The table reports source structure. It does not certify that every error, button state
or dismiss guard works in a running app.

| Exceptions and review points | Reason |
|---|---|
| Availability settings | Each tab has its own save action. A fixed height keeps the tabs still while loading a technician. |
| Stock receipts, stock counts, template status columns | Each row validates independently. Its actions stay next to the row. |
| Work item picker, calendar connections | Embedded forms own their actions inside the picker or connection flow. |
| Entra CIPP, mapping and shared directory, Microsoft email setup | Connection tests, link checks and reloads precede the final operation. These flows still use custom controls. |
| Contact, client, task, ticket and price book imports, migration jobs, export, batch duplicate | File mapping, preview or multi-step actions retain their navigation. |
| Two-factor prompts, service principal keys, co-managed disclosure | Code verification, key issuance and audience review keep dedicated actions. |
| Delete status, clear history, remove licenses, revoke auto-pay, secrets | Destructive or revocation prompts keep their safeguards. |
| Asset assignment | Contact pickers apply changes on selection. Unassign stays separate. |
| Equipment acceptance, packing, bulk printing and materials | Eligibility and scanning steps depend on the records selected. |
| Asset schema editor, holder picker, portal configuration and tag picker | These child editors also render outside dialogs. Some still use manual labels. |
| Command palette, verification codes, setup links and redirect URLs | Search and code entry use dedicated controls. Link and URL inputs are read-only. |
| Opening balances and knowledge base files | File parsing, size and format refusals can happen before an upload joins the selection. The form handles empty submissions. Opening balances still requires a server preview before import. |
| Checklist items and landed cost entries | Each row saves independently. Its required fields are checked separately so they cannot prevent saving the parent. |
| Board editor, project cap and phase prices, kit component list, document template settings | These editors live on pages. Their checks remain outside the dialog migration. |
| Workflow payload editor, diagnostics and imports | Editing a payload, running a diagnostic and resolving rows each have their own inline results. Connection errors and per-step details stay there. |
| Service and integration errors | Some providers and older actions send free text. The review below records the limits of the translation check. |
| Guard rows below | Some primary actions still depend on loading, access, available records, import selection or a server preview. Verify that field errors alone never disable Save. |

| Repository ceiling | Before | Current |
|---|---:|---:|
| `ui-raw-label` | 703 | 435 |
| `ui-error-text` | 432 | 348 |
| `ui-dialog-footer` | 367 | 108 |
| `ui-dialog-heading` | 160 | 85 |
| `ui-required-mark` | 63 | 42 |
| `ui-native-date` | 25 | 16 |
| `ui-overlay-spacing` | 1003 | 858 |
| `ui-raw-button` | 573 | 567 |
| `ui-editor-look` | 6 | 6 |
| `requiredStar` | 160 | 87 |

Before is the first integration of the shared form and spacing branches at `8228423cb4`.
The current totals include later upstream merges. Page fields in mixed files and drawer
headings remain in scope for their own audits. The existing form components own editor
appearance, pinned summaries and dismiss guards.

#### Card 3 review checks

| Path | Expected behavior |
|---|---|
| Inventory receipts and counts | Ctrl/Cmd+Enter submits the focused row. Outside a row it does nothing when several forms are open. A blank count stays unrecorded. An explicit zero is valid. |
| Inventory create and edit dialogs | Ctrl/Cmd+S and Ctrl/Cmd+Enter use the same field checks as the footer and submit once. |
| New credit | Save waits for the client currency. A pending lookup, failed lookup or repeated shortcut cannot grant another credit. |
| Transfer credit | The starting balance, limit, preview and submitted amount use the credit currency. Transfer waits for the selected client. A failed lookup or different currency gives a field error. |
| Quick invoice | Reopening clears the selection until the current lookup succeeds. Late responses, failed refreshes and repeated submissions cannot issue another invoice. |
| Contract assignment and recurrence | Date, renewal and recurrence errors link only to fields still on the form. |
| Asset types and maintenance | Missing names and performed dates link to the corresponding controls. |
| Transfers | Identical locations, missing service lines and empty load quantities have linked errors. |
| Webhooks | Mapping errors, invalid headers and retry configuration errors link to their fields. Server refusals stay inside the open form. |
| Entra remap and unmap | Lists show every inspected contact with wrapping names and internal scrolling. Ambiguous matches also use ordinary width. |
| Payments and refunds | A second submission while a request is pending does not send another request. |
| Project templates, priorities, tax regions, interaction types, time entries and marketplace credentials | The first failed Save links to the visible invalid fields. Legacy tax codes stay read-only. |
| Contact email | The summary links to the address or custom label that needs attention. An email collision focuses the primary address. A new client's optional contact requires an email once contact data is entered. |
| External systems | The small editor checks the custom key, label and URL template before saving. Server refusals appear in the pinned summary. |
| Location, task duplication and credential management | Height and scrolling classes keep the ordinary width limit. |
| Project tasks | Undated tasks can still be saved. A blank template task name shows “Task name is required”. |
| Project status and availability | Project update permission refusals and failed exception writes use translated messages. |
| Contact client change | The list of affected contact groups uses ordinary width, including when rendered by a child component. |
| Invoice email | During refresh there is no form to submit. Only the latest selection can be sent or scheduled. The two actions share a pending request guard. |
| Hour blocks, services, products and project statuses | Repeating a keyboard shortcut while saving does not repeat the write. |
| Group calendars | Only managers with loaded memberships can save edits, including on archived calendars. Access, missing calendar and membership errors use the selected language. Removing the last manager from an active calendar links the refusal to Members. |
| Opportunity creation and estimated values | Repeated submission during a save sends one request. Currency and amounts share the same labelled fields in both forms. The hint lists missing fields while Save stays available. |
| New project and project status updates | The title reads “New project”. Submitting again while a status update is sending sends no second email. |
| New client | A Canadian postal code entered with the US selected becomes valid as soon as the country changes to Canada. |
| Hour block sale and grant | Service stays required while its options load. The same error clears when a service is selected. |
| Pricing schedules | No form or Save action is available for a new schedule without eligible lines. Existing schedules keep their binding. |
| Email template and asset creation | Empty HTML and malformed custom URLs link to their fields. The MSP client error appears once. |
| Pricing policies and conversation drafts | Invalid rates and a missing destination appear in the summary. Changing pricing mode removes hidden fields from the summary. |
| Close ticket | An open email conversation produces one warning. |
| Standard priority, interaction type, category and board imports | With nothing selected, Import links to the list and makes no request. With no available records, only the notice and X remain. |
| Ticket export | Zero selected tickets cannot start a CSV export, even when every export column is checked. |
| Tickets from assets | Title, board, status and priority report errors on blur and link from the summary. A second submission during creation is ignored. |
| Client-provided project items | Only the visible asset or description and quantity fields appear in the summary. Repeated submissions add the item once. |
| Marketing forms | A repeated shortcut during a save sends one request. The capture form explains the slug through field help. |
| Recurring seats and period counts | Guidance has no submit target. Confirmation waits for the current boundary lookup. Unbilled usage refusals are translated. |
| Billing previews | A pending or failed invoice preview cannot generate an invoice. Reviewing service usage cannot apply a price change. |
| License purchases and site audits | Repeating a form submission during a request adds the quantity once or creates one audit. |
| Task assignments and cleanup | Additional agents require a primary agent. The error links to a visible picker. Cleanup lists wrap and scroll through every document and ticket. |
| Credentials | The generator reports missing character sets in its own field. This does not prevent saving a manually entered password. |
| Ticket bundles and schedule entries | Bundling waits for the master and status lookups. Read-only entries have no submit target. A pending entry save blocks another submission. |
| Apply credit | Invalid amounts link to the amount field. The pinned action respects credit availability and invoice eligibility. Changing pages never applies credit. |
| Price removal | Preserved price books appear in a scrolling list at ordinary width. The counts remain visible above the list. |
| Phone types and Xero | Confirmations list affected records at ordinary width and scroll long lists inside the dialog. |

#### Focused submission checks after 15d471e9bb

The review pass exercised the submission path with mocked actions. All 548 distinct
tests below passed. Repeat runs count once. The credential dialog’s `ui-page-spacing`
ceiling fell from five to two. No other ceiling changed in this pass.

Commands ran with `CI=true VITEST_SEED=20260610`. The table gives the command and
Vitest filters from each workspace. The auth and documents package configurations
exclude these TSX tests, so those two ran from the root using the server aliases
and a jsdom include for the named files.

| Workspace | Command and filters | Passed | Failed |
|---|---|---:|---:|
| billing | `vitest run --maxWorkers=3 ContractOverview.legacyTransition automaticInvoices.poOverageDialog automaticInvoices.groupedParentRows ContractLineServiceForm InvoicePreviewPanel.providerCopy.render PriceChangeRolloutDialog.contract CatalogTaxRateBackfill accountingExportsPermissions` | 86 | 0 |
| billing | `npm test -- --maxWorkers=2 CostRatesSettings PriceChangeRolloutDialog.contract` (three price tests also above) | 9 | 0 |
| tickets | `vitest run --maxWorkers=3 BulkBundleDialog BulkChangeStatusDialog RecurringClientOverridesDialog CommentItem.scheduledActions TicketDetails.resolutionClosePrompt TicketExternalLinksSection` | 73 | 0 |
| clients | `npm test -- --maxWorkers=3 QuickAddContact` | 11 | 0 |
| projects | `npm test -- --maxWorkers=3 TaskFormStartDateAndGuard TaskFormRestrictedSurface TaskFormSharedMode TemplateTaskFormDescription` | 74 | 0 |
| assets | `npm test -- --maxWorkers=3 StartAuditDialog` | 5 | 0 |
| inventory | `vitest run --maxWorkers=3 RmaWarrantyPanel` | 39 | 0 |
| scheduling | `vitest run --maxWorkers=3 entryPopup` | 32 | 0 |
| reference-data | `npm test -- --maxWorkers=3 PrioritySettings` | 4 | 0 |
| integrations | `npm test -- --maxWorkers=3 ThreecxIntegrationSettings MicrosoftIntegrationSettings.contract XeroIntegrationSettings.contract OutboundEmailDiagnosticsDialog` | 81 | 0 |
| notifications | `npm test -- --maxWorkers=3 EmailTemplates.validation` | 1 | 0 |
| marketing | `vitest run --config ../billing/vitest.config.ts tests/ChannelDialog.test.tsx tests/CampaignDialog.test.tsx` | 2 | 0 |
| client-portal | `vitest run --maxWorkers=3 ClientAddTicket` | 13 | 0 |
| opportunities | `vitest run --maxWorkers=3 --config ../billing/vitest.config.ts tests/declareStageDialog.test.tsx tests/opportunityDetailHostDeclarations.test.tsx` | 16 | 0 |
| auth | `vitest run --maxWorkers=2` with the jsdom configuration and `RoleManagement.test.tsx` | 5 | 0 |
| documents | Same jsdom run with `ShareLinkDialog.test.tsx` | 8 | 0 |
| msp-composition | `vitest run --maxWorkers=3 ScheduleReportDialog.render` | 13 | 0 |
| server | `vitest run --maxWorkers=2 --coverage.enabled=false InteractionTypeSettings.import AdminWebhooksSetup.mcp ClientBillingSchedule.ui` | 18 | 0 |
| server | `vitest run --maxWorkers=1 --coverage.enabled=false MicrosoftCalendarProviderForm.test.tsx` | 14 | 0 |
| ee/server | `vitest run --config vitest.unit.config.ts` separately for `LicensePurchaseForm.previewErrors` and `credentialsScreen.component` | 47 | 0 |

A direct TypeScript check including test fixtures reproduced five identical
errors at 15d471e9bb in
`automaticInvoices.poOverageDialog.test.tsx`. The mocks infer `never[]` from
empty failure arrays. The runtime assertions passed.

#### Dialog review on 1 January 2027

The starting point was `5d51bdf4b7`. A TypeScript JSX scan covered 412 changed
source files. For titles the scan also included other callers of Dialog and
Drawer. A hit is a source occurrence and can be outside a dialog. The counts
refer to the starting tree, so a retained submit guard with a new field error
counts as fixed. A change to a helper used in several places counts once.

| Search | Hits | Fixed | Retained | What remained |
|---|---:|---:|---:|---|
| B1. Input, TextArea, CustomSelect, SearchableSelect, DatePicker or ClientPicker under a form or overlay without a FormField ancestor | 66 | 34 | 32 | 23 import or duplicate controls, 5 read-only links, 2 verification inputs, one stock-count row and command search. The scan also led to separate checks of controls returned by helpers, including warranty and appointment fields. |
| B2. disabled or saveDisabled using trim, negated selection or zero length | 81 | 8 | 73 | Page and onboarding controls, dependent choices, scanning, record availability, previews, destructive actions and import steps. The appointment approval and file validation actions also changed outside this pattern. |
| B3. if followed immediately by toast.error | 345 | 20 | 325 | Action results, warnings after a save, load and access failures, checks already linked to fields, page controls and the file or workflow steps above. Existing handler guards remain. |
| B4. Conditional error variable followed by p, div, span or Alert | 107 | 27 | 80 | Load failures, diagnostics, page errors, previews, progress and row details. The licensing page keeps its alert and the purchase confirmation now has its own summary. |
| B5. Dialog and Drawer title expressions, including title variables and English resource lookups | 481 | 48 | 433 | 49 changed English keys include the common and client copies of the location title. Existing edit, attachment, action, record and confirmation names remain. 18 drawer shells have no title prop. The drawer heading rule is unchanged. |
| B6. result.error and getErrorMessage calls, plus removed uses compared with origin/main | 759 | 24 | 735 | 612 helper calls and 123 other references remain. These include translated action errors, logs, load failures, page code and provider text. The two lost usage messages were also found by comparing removed calls. |

The source comparison located 35 removed uses of error expressions. It
identified the usage boundary lookup and submission paths, the calendar
sharing paths and cases where the same reason moved into different state.
A static match cannot establish the language of every runtime response.
The remaining free-text responses include integration setup, appointment
management and provider diagnostics. Their localization has not been
verified end to end.

The schedule drawer still returns before rendering the recurrence and
delete confirmations, as on main. Interactive checks belong to the browser
stage. This worktree had no application environment.

#### Verification of the January review

Each package ran `CI=true VITEST_SEED=20260610 npm test -- --maxWorkers=3`
from its own directory. The server runs selected the unit files importing
changed components and the dialog contracts. They used
`vitest run --maxWorkers=3 --coverage.enabled=false` with the server
configuration and `vitest run --config vitest.unit.config.ts --maxWorkers=3`
in ee/server. The latter used Node's experimental web storage switch set to
off. The runs set `SKIP_DB_TESTS=1` and did not provision a database.

| Workspace | Passed | Failed | Skipped |
|---|---:|---:|---:|
| packages/billing | 5502 | 95 | 0 |
| packages/tickets | 3560 | 0 | 0 |
| packages/clients | 1320 | 0 | 0 |
| packages/projects | 1259 | 0 | 0 |
| packages/assets | 1323 | 0 | 0 |
| packages/inventory | 439 | 0 | 0 |
| packages/scheduling | 987 | 0 | 0 |
| packages/auth | 693 | 0 | 0 |
| packages/client-portal | 1011 | 0 | 0 |
| packages/core | 937 | 0 | 6 |
| packages/documents | 265 | 1 | 24 |
| packages/integrations | 1654 | 0 | 0 |
| packages/marketing | 34 | 0 | 0 |
| packages/notifications | 235 | 0 | 0 |
| packages/opportunities | 230 | 0 | 0 |
| packages/reference-data | 47 | 0 | 0 |
| packages/sla | 236 | 0 | 0 |
| packages/surveys | 91 | 0 | 0 |
| packages/ui | 1615 | 0 | 0 |
| ee/packages/workflows | 297 | 0 | 0 |
| server | 514 | 0 | 0 |
| ee/server | 207 | 0 | 0 |

The billing failures were in Chromium-dependent invoice pagination, label,
worksheet, font, quote and PDF rendering tests. Chromium also failed to
start in the two unchanged documents renderer files named below. One
failed in setup. The other received a fallback image. An unsandboxed
rerun was not approved. All three billing files covering the boundary
dialog and the two namespace checks passed together after pseudo-locale
generation, 55 tests in total.

`npm run test:i18n` passed all 143 tests. The UI chrome check, label
check, extension guard and whitespace check passed. ESLint reported
warnings and no errors. TypeScript diagnostics used each workspace's
configuration for changed files. This was not a full repository build.

#### Earlier package and server results

These results predate the focused submission checks. Each package with a test
script ran `CI=true VITEST_SEED=20260610 npm test -- --maxWorkers=3` in its own
directory. For the two servers, the command was
`SKIP_DB_TESTS=1 VITEST_RECYCLE_FORKS=1 vitest run --config <config> --maxWorkers=3 --coverage.enabled=false`
with the unit files importing changed components. The table preserves the results from that earlier run.

| Workspace | Command or server config | Passed | Failed | Skipped |
|---|---|---:|---:|---:|
| ee/packages/calendar | `npm test` | 65 | 0 | 0 |
| ee/packages/microsoft-teams | `npm test` | 142 | 0 | 0 |
| ee/packages/workflows | `npm test` | 297 | 0 | 0 |
| packages/assets | `npm test` | 1319 | 0 | 0 |
| packages/auth | `npm test` | 693 | 0 | 0 |
| packages/billing | `npm test` | 5586 | 0 | 0 |
| packages/client-portal | `npm test` | 1008 | 0 | 0 |
| packages/clients | `npm test` | 1319 | 0 | 0 |
| packages/documents | `npm test` | 265 | 1 | 24 |
| packages/integrations | `npm test` | 1654 | 0 | 0 |
| packages/inventory | `npm test` | 426 | 0 | 0 |
| packages/jobs | `npm test` | 420 | 0 | 0 |
| packages/list-views | `npm test` | 100 | 0 | 0 |
| packages/marketing | `npm test` | 32 | 0 | 0 |
| packages/notifications | `npm test` | 235 | 0 | 0 |
| packages/onboarding | `npm test` | 19 | 0 | 0 |
| packages/opportunities | `npm test` | 227 | 0 | 0 |
| packages/projects | `npm test` | 1256 | 0 | 0 |
| packages/reference-data | `npm test` | 45 | 0 | 0 |
| packages/reporting | `npm test` | 682 | 0 | 0 |
| packages/scheduling | `npm test` | 968 | 0 | 0 |
| packages/sla | `npm test` | 236 | 0 | 0 |
| packages/surveys | `npm test` | 91 | 0 | 0 |
| packages/tags | `npm test` | 76 | 0 | 0 |
| packages/telephony | `npm test` | 334 | 0 | 0 |
| packages/tickets | `npm test` | 3557 | 0 | 0 |
| packages/ui | `npm test` | 1614 | 0 | 0 |
| server | `vitest.config.ts` | 1981 | 0 | 0 |
| ee/server | `vitest.unit.config.ts` | 1050 | 0 | 0 |

Billing initially had 5,490 passes and 96 failures. Commit `7772493a91` records
the successful rerun after correcting the cadence test and enabling headless
PDF rendering.

In documents, Chromium failed to launch. The renderer returned its fallback
image, so setup failed in `renderHtmlToPng.test.ts` and one assertion failed
in `GenericFileDocumentHandler.previewSsrf.test.ts`. The 24 skipped tests
belong to that earlier run. Neither the two tests nor their renderer or
handler changed in the dialog migration. The focused document dialog run
above passed separately.

#### Project status and confirmation checks

| First browser checks | What to check |
|---|---|
| Phase row and Edit project | Open task statuses, change a status and check dismissal with unsaved edits. Both use `ProjectTaskStatusSettings`. |
| Task status library | Create and edit a status, leave the name empty, follow its summary link, then open Choose icon. |
| Status columns | Check Delete status with affected tasks, the move target and the confirmation action. The scope chip and column list do not own separate dialog shells. |
| New status from projects and templates | `packages/ui/src/components/QuickAddStatus.tsx` uses ordinary width, shared fields and pinned actions. Try a blank and duplicate name and follow the summary link. |
| Template task statuses | Check the replacement action and chooser in `TemplateStatusManager`. |
| Shared confirmations | Check a plain question and an unblocked delete at 448 px. Affected or blocking records need 768 px, wrapping names and an internally scrolling list. |

No runtime was provided for this pass. The browser pipeline still needs to check light
and dark themes, a 390 px viewport, a failed save while scrolled, and the X, Escape and
backdrop guards. The remaining examples are grouped here for comparison.

| Package | Examples |
|---|---|
| Billing | Create custom contract line, Add discount |
| Tickets | Assign selected tickets, Close ticket |
| Clients | New client |
| Projects | Add new project |
| Assets | Quick add asset with automatic and manual tags, then a custom asset type |
| Inventory | Add purchase order |
| Scheduling | Schedule entry |
| Other | New password, Create authorization bundle, portal support ticket |

#### Width and footer exceptions

Custom widths remain on the following tables, previews, editors and multi-step surfaces.
The compact and expanded Quick Ask overlay uses two widths. The wizard navigation and
destructive actions retain their own verbs. A wide surface that contains an editable
form still needs review before its width can be considered final.

| Area | Custom width in source | Dialogs |
|---|---|---|
| billing | `max-w-4xl` | `AddContractLinesDialog`, `QuoteDetail #2`, `ServiceSelectionDialog`, `PriceChangeRolloutDialog`, `RateReviewDialog` |
| client-portal | `max-w-4xl` | `ClientDocumentsPage`, `TicketDetails #2` |
| clients | `max-w-4xl` | `ContactBentoLayout #1` |
| ee | `max-w-4xl` | `QuickAskOverlay`, `EntraDiagnosticsDialog`, `EntraSharedDirectoryEditorDialog`, `WorkflowRunDialog`, `ExpressionEditorField`, `InputMappingEditor`, `WorkflowTextTemplateEditor` |
| ee workflows | `max-w-4xl` | `EventsCatalogV2 #1`, `EventsCatalogV2 #2`, `EventsCatalogV2 #3` |
| integrations | `max-w-4xl` | `OutboundEmailDiagnosticsDialog` |
| inventory | `max-w-4xl` | `CycleCountsManager #2`, `SalesOrderDetail #1` |
| notifications | `max-w-4xl` | `ApplyEmailBrandingDialog #1`, `TemplateVariableReference` |
| onboarding | `max-w-4xl` | `OnboardingWizard` |
| projects | `max-w-4xl` | `TemplateCreationWizard` |
| ee | `max-w-5xl` | `UpdatePatchSection` |
| server | `max-w-5xl` | `PriceBookImportDialog` |
| billing | `max-w-6xl` | `ErroredSyncOpsDialog` |
| documents | `max-w-6xl` | `DocumentStorageCard` |
| ee | `max-w-6xl` | `XcitiumDeviceBrowser` |
| notifications | `max-w-6xl` | `EmailTemplates #1` |
| surveys | `max-w-6xl` | `TemplateList` |
| notifications | `max-w-[92rem]` | `EmailTemplates #2` |

#### Shared effects outside a single dialog

- Plain shared confirmations open at the small width.
- Shared delete prompts use ordinary width for lists, where long record names wrap.
- The custom asset attribute editor also shows shared labels, required marks and field errors when embedded in asset editing.
- Schedule entry fields use the same controls when the entry opens in a drawer.
- The task status editor also appears in Edit project.
- The shared New status dialog also changes in project and template creation flows.
- Project template fields that share required label translations use the field mark.
- Contact details editors use shared labels in their parent forms.
- Quick Ask uses its title bar and X in both modes.
- Usage configuration keeps its standalone title and uses the section heading inside a shared form.

New validation and section copy is present in the locale files. German wording and
product terminology still need human review.

#### Checkbox, radio and typeface handoff

The file scan below uses the initial integration tree. It includes controls and type
styles outside the dialog in mixed files. The current dialog scan found no literal
checkbox or radio inputs in the scanned tags. Review identifiers, code, keys, units and
values separately in the files with remaining monospace. No new lint rule is added here.

| Area | Raw choices before | Monospace before | Monospace inside dialogs now |
|---|---|---|---|
| assets | `QuickAddAsset` | `AssetDashboardClient`, `AssociatedAssets`, `QuickAddAsset`, `AssetAuditDetail`, `AssetNumberingSettings`, `AssetTypesManager` | – |
| auth | – | `PolicyTwoFactorFlow` | `PolicyTwoFactorFlow` |
| billing | `InvoicePreviewPanel`, `SendInvoiceEmailDialog`, `GrantHourBlockDialog`, `QuickAddProduct`, `ServiceCategoriesSettings`, `ServiceTypeSettings` | `AutomaticInvoices`, `AccountingExportsTab`, `ScheduleTable`, `QuickAddProduct` | `AccountingExportsTab`, `QuickAddProduct` |
| client-portal | `UserManagementSettings` | `AppointmentsPage` | `AppointmentsPage` |
| clients | `MergeClientsDialog` | `ClientBillingSchedule` | `ClientBillingSchedule` |
| ee | – | `CredentialsScreen`, `EntityCredentialsSection`, `ProductMarketplacePanel`, `AccountManagement`, `ExtensionDetailsModal`, `EntraDirectConsentDialog`, `WorkflowDesigner`, `WorkflowRunDialog` | `AccountManagement`, `ExtensionDetailsModal`, `EntraDirectConsentDialog`, `WorkflowDesigner`, `WorkflowRunDialog` |
| ee calendar | – | `CalendarIntegrationsSettings` | – |
| ee workflows | – | `EventsCatalogV2` | `EventsCatalogV2` |
| integrations | `EmailSenderRoutingCards`, `RmmAlertAutomationSettings` | `AccountingMappingDialog`, `GmailDiagnosticsDialog`, `MicrosoftProfileFormDialog` | `AccountingMappingDialog`, `GmailDiagnosticsDialog`, `MicrosoftProfileFormDialog` |
| inventory | – | `CycleCountsManager`, `ImportOpeningBalances`, `KitManager`, `LoanersManager`, `PurchaseOrdersManager`, `SalesOrderDetail`, `StockUnitsManager`, `TransfersManager`, `UnitHistoryDialog`, `VendorPriceList` | `CycleCountsManager`, `ImportOpeningBalances`, `PurchaseOrdersManager`, `SalesOrderDetail`, `TransfersManager`, `UnitHistoryDialog`, `VendorPriceList` |
| notifications | – | `EmailTemplates`, `TemplateVariableReference` | `EmailTemplates` |
| opportunities | – | `TmOnePagerDialog` | `TmOnePagerDialog` |
| projects | `PhaseTaskImportDialog`, `ProjectMaterialsDrawer` | `ProjectStagingPage` | – |
| reference-data | `ConflictResolutionDialog` | – | – |
| server | `InteractionTypeSettings` | `ExternalSystemsSettings`, `AllowedDownloadHostsCard`, `MigrationJobsHome`, `SecretDialog`, `SecretsManagement`, `AdminWebhooksSetup` | `SecretDialog`, `SecretsManagement`, `AdminWebhooksSetup` |
| tickets | `BulkSetDueDateDialog`, `TicketImportDialog`, `BoardsSettings`, `CategoriesSettings`, `TicketProperties` | `CommentMetadataDebugModal` | `CommentMetadataDebugModal` |

#### Additional dialog files

| Component | Card 3 |
|---|---|
| `packages/client-portal/src/components/settings/ClientDetailsSettings.tsx` | Existing<br>ordinary |
| `packages/client-portal/src/components/tickets/TicketDetails.tsx` | Changed<br>ordinary<br>custom |
| `packages/clients/src/components/clients/ClientDetails.tsx` | Existing<br>ordinary |
| `packages/documents/src/components/DocumentStorageCard.tsx` | Changed<br>custom |
| `ee/server/src/components/chat/Chat.tsx` | Existing<br>ordinary |
| `ee/server/src/components/settings/extensions/ExtensionDetailsModal.tsx` | Existing<br>ordinary · label |
| `ee/server/src/components/settings/integrations/NinjaOneIntegrationSettings.tsx` | Changed<br>ordinary |
| `ee/server/src/components/tickets/SynthesizeConversation.tsx` | Changed<br>ordinary · form · actions · guard |
| `ee/server/src/components/workflow-designer/WorkflowDesigner.tsx` | Changed<br>ordinary<br>ordinary<br>ordinary<br>ordinary · form · actions |
| `packages/ee/src/components/licensing/ReduceLicensesModal.tsx` | Changed<br>small |
| `packages/integrations/src/components/csv/CSVExportLockResetPanel.tsx` | Changed<br>ordinary · form · actions · guard |
| `packages/onboarding/src/components/steps/TicketingConfigStep.tsx` | Changed<br>ordinary · heading |
| `packages/projects/src/components/PhaseListItem.tsx` | Changed<br>ordinary · actions |
| `packages/projects/src/components/ProjectDetailsEdit.tsx` | Changed<br>small<br>ordinary |
| `packages/projects/src/components/project-templates/TemplateEditor.tsx` | Changed<br>ordinary |
| `server/src/components/settings/profile/ApiKeysSetup.tsx` | Existing<br>ordinary |
| `server/src/components/co-managed/CoManagedRequesterTaskConversation.tsx` | Changed<br>ordinary |
| `server/src/components/co-managed/CoManagedUpgradePurchase.tsx` | Existing<br>ordinary |
| `packages/tickets/src/components/ticket/conversation/TicketConversationShareDialog.tsx` | Changed<br>ordinary · form · actions |
| `packages/tickets/src/components/templates/TicketTemplateEditor.tsx` | Changed<br>ordinary · form · actions |

#### Original audit with current implementation

Dialogs with fields, one row for each file.

| Dialog | Title | Width | Labels | Required | Validation | Footer | Headings | Other fields | Count | Card 3 |
|---|---|---|---|---|---|---|---|---|---|---|
| `assets: AssetAssigneeRow` | Assign this asset | 448 | 1/0/0 | 0/0/0 | toast; Save + Save off | named, Cancel last, sticky | – | – | foot 1 | Changed<br>small · fields |
| `assets: AssetDashboardClient` † | Set asset status; Set asset location; Delete selected assets; Assign to contact; Add to group | 448 (2), 512 (3) | 1/0/2 | 0/0/0 | toast; server + Save off | named, sticky (2); delete, sticky; named, Cancel last, sticky; FormActions, sticky | – | – | foot 4, label 2 | Changed<br>small · form · actions<br>small · form · actions<br>ordinary<br>small · fields<br>small · form · actions |
| `assets: AssetSignedInUserRow` | Map signed-in user to a contact | 448 | 1/0/0 | 0/0/0 | toast; Save | none here | – | – | 0 | Changed<br>small · fields |
| `assets: AssociatedAssets` | Add asset | 768 | 0/0/1 | 0/0/0 | toast; Save | named, sticky | – | – | foot 1, label 1 | Changed<br>ordinary · form · actions |
| `assets: audits/AssetAuditDetail` | Complete audit; Cancel audit; Add unexpected asset | 448 (2), 576 | 0/0/0 | 0/0/0 | – | named, body (2); Close only, body | – | – | foot 3 | Changed<br>small<br>small<br>ordinary |
| `assets: audits/StartAuditDialog` | Start site audit | 512 | 1/4/0 | 0/0/0 | – | named, body | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `assets: checkouts/CheckInDialog` | Check in asset | 448 | 4/0/0 | 0/0/0 | toast; Save | named, sticky | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `assets: checkouts/CheckOutDialog` | Transfer asset / Check out asset | 512 | 3/1/0 | 0/0/0 | toast; Save + Save off | named, sticky | – | DatePicker | foot 1 | Changed<br>ordinary · form · actions |
| `assets: checkouts/CheckoutRequestControls` | Reject checkout request | 448 | 1/0/0 | 0/0/0 | toast; server | named, sticky | – | – | foot 1 | Changed<br>small · form · actions |
| `assets: checkouts/EditExpectedCheckinDialog` | Edit expected check-in | 448 | 0/0/0 | 0/0/0 | toast; Save | FormActions, sticky | – | DatePicker | 0 | Changed<br>small · form · actions |
| `assets: checkouts/MarkAcceptedDialog` | Mark checkout accepted | 448 | 1/0/0 | 0/0/0 | toast; Save + Save off | Save, sticky | – | – | foot 1 | Changed<br>small · form · actions |
| `assets: CreateTicketFromAssetButton` | Create ticket from asset | 768 | 6/0/0 | 0/0/0 | toast; server + Save off | named, sticky | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `assets: custody/CustodyDialogs` † | (from data) | 576 | 3/4/0 | 0/0/0 | red border; Save | Save, sticky | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `assets: LabelFirstAssetIntake` | Label-first intake | 768 | 1/0/1 | 0/0/0 | – | named, body | – | – | label 1, foot 1 | Changed<br>ordinary · form · actions |
| `assets: licenses/LicenseFormDialog` | Edit license / Create license | 672 | 13/2/1 | 2/0/0 | – | Save, sticky | – | DatePicker ×2, NumericInput, CurrencyInput | foot 1, label 1 | Changed<br>ordinary · form · actions |
| `assets: licenses/LicenseSeatCheckInDialog` | Check in seat | 448 | 1/0/0 | 0/0/0 | – | named, sticky | – | – | foot 1 | Changed<br>small · form · actions |
| `assets: MaintenanceCommandCenter` † | Select an asset; Skip maintenance | 768 (2) | 0/2/0 | 0/0/0 | toast; server + Save off | Close only, sticky; wizard, sticky | – | – | foot 2 | Changed<br>ordinary · fields<br>ordinary · form · actions |
| `assets: MaintenanceCompletionDialog` | Complete maintenance | 768 | 1/2/0 | 0/0/0 | – | named, sticky | – | **browser date** | foot 1, date 1 | Changed<br>ordinary · form · actions |
| `assets: QuickAddAsset` † | Quick add asset | 480 | 1/0/25 | 2/0/10 | red border, box 3, toast; Save + Save off | named, sticky | h3 | CurrencyInput | label 25, foot 1, head 1 | Changed<br>ordinary · form · actions |
| `assets: settings/AssetNumberingSettings` † | Edit client prefix / Add client prefix | 512 | 1/0/1 | 0/0/0 | box 2; Save + Save off | FormActions, sticky | – | – | label 1 | Changed<br>small · form · actions |
| `assets: settings/AssetStatusesManager` | Edit status / Add status | 512 | 0/0/2 | 0/0/0 | toast; Save + Save off | FormActions, sticky | – | – | label 2 | Changed<br>small · form · actions |
| `assets: settings/AssetTypesManager` | Edit asset type / Add asset type; Delete asset type | 672, 768 | 0/3/0 | 0/0/0 | box 3; Save | Save, sticky; delete, sticky | – | NumericInput | foot 2 | Changed<br>ordinary · form · actions<br>ordinary |
| `assets: settings/RemoteAccessLinksManager` † | Edit remote access link / Add remote access link | 576 | 0/0/2 | 0/0/0 | toast; Save | FormActions, sticky | – | – | label 2 | Changed<br>small · form · actions |
| `assets: tabs/CreateMaintenanceScheduleDialog` | Edit maintenance schedule / Schedule maintenance | 768 | 1/9/0 | 5/0/12 | box 1; Save | Save, sticky | – | DatePicker, NumericInput | foot 1 | Changed<br>ordinary · form · actions |
| `assets: tabs/EditAssetSoftwareDialog` | Add software / Edit software | 768 | 0/5/0 | 0/0/0 | – | FormActions, sticky | – | DatePicker | 0 | Changed<br>ordinary · form · actions |
| `assets: tabs/RelatedAssetsTab` | Link asset | 768 | 0/0/2 | 0/0/0 | toast; server + Save off | named, sticky | – | – | foot 1, label 2 | Changed<br>ordinary · form · actions |
| `auth: PolicyTwoFactorFlow` | none | 448 | 0/0/0 | 0/0/0 | box 1; server + Save off | named, body | h2 | – | head 1, foot 1 | Changed<br>small · controls |
| `auth: settings/policy/RoleManagement` | … (read-only); Create new role; Edit role | 768 (3) | 0/6/2 | 0/0/1 | toast; Save + Save off | none here; named, body; FormActions, body | – | – | label 2 | Changed<br>ordinary<br>ordinary · form · actions<br>ordinary · form · actions |
| `auth: TwoFA` | none | 384 | 0/0/0 | 0/0/0 | – | none here | h2 | – | head 1 | Changed<br>small · controls |
| `billing: accounting/AccountingExportsTab` | New accounting export; Accounting export batch | 768 (2) | 0/7/0 | 0/0/0 | toast; Save | named, sticky; none here | – | DatePicker ×2 | foot 1 | Changed<br>ordinary · form · actions<br>ordinary · form · actions |
| `billing: accounting/QuickBooksUnmappedItemsDialog` | Unmapped QuickBooks items | 672 | 0/0/0 | 0/0/0 | box 1; typing | Save, sticky | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `billing: AutomaticInvoices` † | Reverse recurring invoice; Invoice preview | 768 (2) | 2/0/0 | 0/0/0 | box 3; Save + Save off | delete, sticky; named, sticky | h4 ×5, h3 | – | head 6, foot 2, err 1 | Changed<br>ordinary<br>ordinary · form · actions · heading |
| `billing: contract-lines/ContractLineServiceForm` | Edit service configuration | 896 | 0/0/1 | 0/0/0 | – | none here | – | **browser date** | label 1, date 1 | Changed<br>sections · form · actions |
| `billing: contract-lines/EditContractLineServiceQuantityDialog` | Edit service quantity | 768 | 0/0/2 | 0/0/0 | box 1; Save | FormActions, body | – | NumericInput, CurrencyInput | label 2, err 1 | Changed<br>ordinary · form · actions |
| `billing: contract-lines/TemplateLineServiceForm` | Edit service configuration | 672 | 0/1/0 | 0/0/0 | box 1; Save | Save, sticky | – | NumericInput | foot 1 | Changed<br>ordinary · form · actions |
| `billing: ContractLineDialog` † | Edit contract line preset / Add contract line preset | 768 | 3/17/0 | 1/0/8 | red border, box 1; Save | Save, sticky | h3 ×5, h4 | NumericInput ×3, CurrencyInput ×3 | foot 1, head 6 | Changed<br>sections · form · actions |
| `billing: contracts/AddContractLinesDialog` | Add contract lines from presets | 896 | 0/0/0 | 0/0/0 | box 1; Save | named, sticky | – | – | foot 1 | Changed<br>custom · form · actions |
| `billing: contracts/ContractDialog` | Edit contract / New contract | sections | `FormField` | `required` | field, pinned box | FormActions, sticky | `FormSection` | DatePicker ×2, NumericInput ×2, CurrencyInput | 0, done in card 2 | Changed<br>sections · form · actions |
| `billing: contracts/ContractDiscounts` | Edit discount / Add discount | 512 | 0/11/0 | 2/0/0 | box 2; Save | FormActions, sticky | – | **browser date** ×2, NumericInput ×2, CurrencyInput | date 2 | Changed<br>ordinary · form · actions |
| `billing: contracts/ContractLineEditDialog` | Edit contract line: … / Unnamed line | 448 | 1/4/0 | 0/0/0 | box 1; Save | FormActions, sticky | h4 ×2 | CurrencyInput | head 2 | Changed<br>ordinary · form · actions |
| `billing: contracts/ContractLineRateDialog` | Set custom rate for … | 448 | 0/1/0 | 0/0/0 | box 1; Save | Save, sticky | – | CurrencyInput | foot 1 | Changed<br>small · form · actions |
| `billing: contracts/ContractPlanRateDialog` | Set custom rate for … | 448 | 0/1/0 | 0/0/0 | box 1; Save | Save, sticky | – | CurrencyInput | foot 1 | Changed<br>small · form · actions |
| `billing: contracts/ContractWizard` † | Contract created / Edit contract / Create new contract | 896 | 1/0/0 | 0/0/0 | red border, box 1, toast; Save | Close only, sticky | – | – | foot 1, err 1 | Changed<br>sections · form |
| `billing: contracts/CreateCustomContractLineDialog` † | Create custom contract line | 768 | 2/20/0 | 1/0/6 | red border, box 2; Save | named, sticky | h3 ×6, h4 | **browser date** ×2, NumericInput ×3, CurrencyInput ×3 | foot 1, head 7, date 2 | Changed<br>sections · form · actions |
| `billing: contracts/PricingScheduleDialog` | Edit pricing schedule / Add pricing schedule | 512 | 3/7/0 | 0/5/0 | box 1; Save | Save, sticky | – | DatePicker ×2, NumericInput, CurrencyInput | foot 1, star 5 | Changed<br>ordinary · notice<br>ordinary · form · actions |
| `billing: contracts/UsageLegacyTransitionDialog` | Set up recurring seats / Report a period count | 768 | 0/0/1 | 0/0/0 | box 1; server | named, sticky | – | **browser date** | foot 2, label 1, date 1 | Changed<br>ordinary · form · actions · guard (period count only) |
| `billing: credits/AddCreditButton` | Add credit | 768 | 2/1/0 | 1/1/0 | box 1; Save + Save off | named, body | – | DatePicker, CurrencyInput | star 1, foot 1 | Changed<br>ordinary · form · actions · guard |
| `billing: credits/EditCreditExpirationDialog` | none | 768 | 0/0/0 | 0/0/0 | box 1; Save | FormActions, body | h2 | DatePicker | head 1 | Changed<br>ordinary · form · actions |
| `billing: credits/ExpireCreditDialog` | none | 768 | 0/1/0 | 0/0/0 | box 2; server | delete, body | h2 | – | head 1, foot 1 | Changed<br>ordinary · form |
| `billing: credits/TransferCreditDialog` | none | 768 | 1/2/0 | 1/1/0 | box 1; server + Save off | named, body | h2 | CurrencyInput | head 1, star 1, foot 1 | Changed<br>ordinary · form · actions · guard |
| `billing: EditContractLineServiceQuantityDialog` | Edit quantity for … | 425 | 0/1/0 | 0/0/0 | field 1, box 1; typing + Save + Save off | Save, body | – | NumericInput | err 2, foot 1 | Changed<br>small · form · actions |
| `billing: hour-blocks/AdjustHourBlockDialog` | Adjust remaining hours | 768 | 0/2/0 | 0/0/0 | box 1; Save | named, body | – | NumericInput | foot 1 | Changed<br>ordinary · form · actions |
| `billing: hour-blocks/EditExpirationDialog` | Edit expiration | 768 | 0/1/0 | 0/0/0 | box 1; Save | Save, body | – | DatePicker | foot 1 | Changed<br>ordinary · form · actions |
| `billing: hour-blocks/GrantHourBlockDialog` | Grant hour block | 768 | 0/6/1 | 0/0/0 | box 1; Save + Save off | named, body | – | DatePicker, NumericInput, CurrencyInput | label 1, foot 1 | Changed<br>ordinary · form · actions |
| `billing: hour-blocks/ManuallyExpireHourBlockDialog` | Expire hour block | 768 | 0/1/0 | 0/0/0 | box 1; Save | delete, body | – | – | foot 1 | Changed<br>ordinary · form |
| `billing: hour-blocks/SellHourBlockDialog` | Sell hour block | 768 | 0/6/1 | 0/0/0 | box 1; Save + Save off | named, body | – | DatePicker, NumericInput, CurrencyInput | label 1, foot 1 | Changed<br>ordinary · form · actions |
| `billing: hour-blocks/VoidHourBlockDialog` | Void hour block | 768 | 0/1/0 | 0/0/0 | box 1; Save | delete, body | – | – | foot 1 | Changed<br>ordinary · form |
| `billing: invoicing/AlgaPayDelegationStatusBanner` | Withdraw invoice from AlgaPay; Mark AlgaPay discrepancy reconciled | 448 (2) | 2/0/0 | 0/0/0 | box 1; server + Save off | delete, sticky; Save, sticky | – | – | foot 2 | Changed<br>small · form<br>small · form · actions |
| `billing: invoicing/InvoicePaymentsDialog` † | Payments — … / Payments | 672 | 2/0/0 | 0/0/0 | box 1; server + Save off | Close only, sticky | – | – | foot 1 | Changed<br>ordinary |
| `billing: invoicing/InvoicePreviewPanel` † | Apply credit; Use accounting system tax; Void invoice | 768 (3) | 1/0/1 | 0/0/0 | box 5; server + Save off | none here; named, body; delete, body | – | – | foot 2, label 1 | Changed<br>Apply credit moved to `CreditApplicationUI`<br>ordinary · form · actions<br>ordinary · form |
| `billing: invoicing/ProjectBillingReviewTab` † | Hold … entries / Hold entry | 768 | 0/0/0 | 0/0/0 | box 1, toast; server + Save off | named, sticky | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `billing: invoicing/RecordPaymentDialog` | Record payment — … / Record payment | 512 | 4/0/2 | 1/0/0 | box 1; Save | named, sticky | – | DatePicker, CurrencyInput | foot 1, label 2 | Changed<br>ordinary · form · actions |
| `billing: invoicing/SendInvoiceEmailDialog` | Send invoice email | 672 | 0/0/4 | 0/0/0 | red border, box 1, toast; server | named, sticky | h3 | – | foot 1, label 4, head 1, err 1 | Changed<br>ordinary · form · actions |
| `billing: payments/AlgaPayCollectionsPanel` | Withdraw invoice from AlgaPay | 448 | 1/0/0 | 1/0/0 | box 1; Save + Save off | delete, sticky | – | – | foot 1 | Changed<br>small · form |
| `billing: payments/AlgaPayRefundDialog` | Issue AlgaPay refund | 512 | 3/0/0 | 2/0/0 | box 1; server | delete, sticky | – | CurrencyInput | foot 1 | Changed<br>small · form |
| `billing: payments/AlgaPayReviewQueuePanel` | Resolve reconciliation conflict | 448 | 1/0/0 | 1/0/0 | box 1; server + Save off | Save, sticky | – | – | foot 1 | Changed<br>small · form · actions |
| `billing: project-billing/BillingSetupWizard` | Enable project billing | 768 | 0/7/0 | 0/0/0 | toast; server | named, sticky | – | CurrencyInput ×2 | foot 1 | Changed<br>ordinary · form · actions |
| `billing: project-billing/ProjectBillingView` | Edit billing terms | 768 | 0/2/0 | 0/0/0 | toast; Save | FormActions, sticky | – | CurrencyInput | 0 | Changed<br>ordinary · form · actions |
| `billing: project-billing/ScheduleEntryDialog` | Edit schedule entry / Add milestone or deposit | 768 | 2/8/0 | 0/0/0 | toast; server | Save, sticky | – | DatePicker, CurrencyInput, NumericInput | foot 1 | Changed<br>ordinary · form · actions |
| `billing: project-billing/ScheduleTable` | Recalculate project total; Hold entry | 768 (2) | 0/1/0 | 0/0/0 | toast; server | named, sticky (2) | – | – | foot 2 | Changed<br>ordinary · form · actions<br>ordinary · form · actions |
| `billing: quotes/QuoteDetail` † | Conversion preview; Quote preview; Approve quote / Request changes | 768 (2), 896 | 0/0/1 | 0/0/0 | red border, box 3; Save + Save off | named, sticky (2); Close only, sticky | h3 ×4, h4 | – | foot 3, head 6, label 1 | Changed<br>ordinary · heading<br>custom<br>ordinary · form · actions |
| `billing: quotes/QuoteForm` † | Send quote to client; Approve quote / Request changes; Conversion preview | 768 (3) | 0/0/18 | 0/0/0 | box 6, toast; Save + Save off | named, sticky (3) | h3 ×4, h4 | rich text, DatePicker ×2 | err 1, label 18, foot 3, head 6 | Changed<br>ordinary · form · actions<br>ordinary · form · actions<br>ordinary · heading |
| `billing: quotes/QuoteMarkAcceptedDialog` | Mark quote as accepted | 768 | 0/0/1 | 0/0/0 | – | named, sticky | – | – | foot 1, label 1 | Changed<br>ordinary · form · actions |
| `billing: quotes/QuoteSendDialog` | Send quote to client | 768 | 0/0/4 | 0/0/0 | – | named, sticky | – | – | foot 1, label 4 | Changed<br>ordinary · form · actions |
| `billing: settings/billing/CostRatesSettings` | Cost rate; Worked time exists in this range | 768 (2) | 0/4/0 | 0/0/0 | toast; server + Save off | FormActions, sticky; wizard, sticky | – | DatePicker ×2, CurrencyInput | foot 2 | Changed<br>ordinary · form · actions<br>ordinary · form · actions |
| `billing: settings/billing/PriceChangeRolloutDialog` | Service usage / Price change rollout | 896 | 0/0/1 | 0/0/0 | box 1; server | wizard, sticky | – | DatePicker | foot 1, label 1 | Changed<br>custom · form · actions · guard (rollout only) |
| `billing: settings/billing/QuickAddProduct` † | Edit product / Add product | 768 | 1/0/28 | 0/0/6 | box 1, toast; Save | Save, sticky | – | CurrencyInput ×2, NumericInput ×2 | label 28, foot 1, err 1 | Changed<br>ordinary · form · actions |
| `billing: settings/billing/QuickAddService` | Add new service | 550 | 0/9/1 | 2/0/8 | red border, box 3, toast; Save + Save off | Save, sticky | – | CurrencyInput, NumericInput ×2 | foot 1, err 2, label 1 | Changed<br>ordinary · form · actions |
| `billing: settings/billing/RateReviewDialog` † | Rate review | 896 | 0/0/0 | 0/0/0 | box 1; server | named, sticky | – | – | foot 1 | Changed<br>custom · form · actions |
| `billing: settings/billing/ServiceCatalogManager` † | Edit service | 768 | 1/0/9 | 1/0/2 | box 2, toast; Save | FormActions, sticky | – | CurrencyInput, NumericInput ×2 | err 2, label 9 | Changed<br>ordinary · form · actions |
| `billing: settings/billing/ServiceCategoriesSettings` | Edit service category / Add service category; Import standard service categories; Resolve import conflicts | 768 (3) | 0/3/3 | 0/0/2 | box 2, toast; Save | Save, sticky; named, sticky (2) | – | NumericInput | foot 3, label 3 | Changed<br>ordinary · form · actions<br>ordinary · form · actions<br>ordinary · form · actions |
| `billing: settings/billing/ServiceTypeSettings` | Edit custom service type / Add custom service type; Import standard service types; Resolve import conflicts | 768 (3) | 0/1/6 | 2/0/5 | red border, box 1, toast; Save | FormActions, sticky; named, sticky (2) | h4 | NumericInput ×2 | label 6, foot 2, head 1 | Changed<br>ordinary · form · actions<br>ordinary · form · actions · label<br>ordinary · form · actions |
| `billing: settings/tax/CatalogTaxRateBackfill` | Apply default tax rate | 672 | 0/0/1 | 0/0/0 | box 1, toast; server + Save off | named, sticky | – | – | foot 1, label 1 | Changed<br>ordinary · form · actions |
| `billing: settings/tax/TaxComponentEditor` | Edit tax component / Add tax component; Delete tax component | 768 (2) | 0/6/0 | 0/0/5 | field 3, toast; Save | FormActions, body; delete, body | – | DatePicker ×2, NumericInput ×2 | err 3 | Changed<br>ordinary · form · actions<br>small |
| `billing: settings/tax/TaxHolidayManager` | Edit tax holiday / Add tax holiday; Delete tax holiday | 768 (2) | 0/3/0 | 0/0/12 | field 3, toast; Save | FormActions, body; delete, body | – | DatePicker ×2 | err 3 | Changed<br>ordinary · form · actions<br>small |
| `billing: settings/tax/TaxRateDialog` | Edit tax rate / Add new tax rate | 768 | 0/5/0 | 0/0/8 | red border, box 2; Save | Save, sticky | – | DatePicker ×2, NumericInput | foot 1 | Changed<br>ordinary · form · actions |
| `billing: settings/tax/TaxRegionDialog` | Edit tax region / Add new tax region | 768 | 0/3/0 | 0/0/0 | field 2, toast; Save | FormActions, body | – | – | err 2 | Changed<br>ordinary · form · actions |
| `billing: settings/tax/TaxThresholdEditor` † | Edit tax bracket / Add tax bracket; Delete tax bracket | 768 (2) | 0/4/0 | 0/0/3 | field 3, box 2, toast; Save | FormActions, body; delete, body | – | CurrencyInput, NumericInput ×3 | err 3 | Changed<br>ordinary · form · actions<br>small |
| `billing: ticket/QuickInvoiceTicketDialog` | Quick invoice this ticket | 672 | 0/0/3 | 0/0/0 | box 2; Save + Save off | named, Cancel middle, sticky | h3 ×4 | – | foot 1, head 4, label 3 | Changed<br>sections · form · actions |
| `billing: UsageTracking` | Edit usage record / Add usage record | 768 | 0/5/1 | 0/1/0 | box 1; Save + Save off | Save, sticky | – | DatePicker, NumericInput | foot 1, label 1, star 1 | Changed<br>ordinary · form · actions |
| `client-portal: appointments/RequestAppointmentModal` † | Edit appointment request / Request appointment | 768 | 2/0/2 | 0/1/0 | box 1; Save + Save off | wizard, sticky | – | – | label 2, star 1, foot 1 | Changed<br>ordinary |
| `client-portal: assets/ClientEquipmentPage` | Accept … / Decline … | 768 | 2/0/0 | 0/0/0 | box 2; Save | Save, body | – | – | foot 1 | Changed<br>ordinary · fields |
| `client-portal: billing/AlgaPayPaymentMethodsPanel` † | Revoke auto-pay consent; AlgaPay hosted setup link | 448, 512 | 2/1/0 | 0/0/0 | box 1; Save | delete, body; named, body | – | CurrencyInput, NumericInput | foot 2 | Changed<br>small<br>small · controls |
| `client-portal: billing/QuoteLinkDecisionPanel` † | Reject quote | 768 | 3/0/0 | 1/0/0 | box 2; Save + Save off | named, sticky | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `client-portal: settings/UserManagementSettings` † | Deactivate user and dispose of open work | 512 | 0/6/2 | 0/0/0 | box 1; Save + Save off | delete, sticky | – | – | foot 1, label 2 | Changed<br>ordinary · fields · label |
| `client-portal: tickets/ClientAddTicket` | Create support ticket | 768 | 0/0/0 | 0/0/0 | box 1, toast; Save | named, sticky | – | rich text | foot 1 | Changed<br>ordinary · form · actions |
| `clients: clients/AlgaPayBillingProfileAutopay` † | AlgaPay hosted setup link; Revoke AlgaPay auto-pay consent | 512, 448 | 2/1/0 | 0/0/0 | toast; Save | named, body; delete, body | – | CurrencyInput, NumericInput | foot 2 | Changed<br>small · controls<br>small |
| `clients: clients/ClientAutopaySettings` † | Card setup link | 512 | 1/0/0 | 0/0/0 | toast; server + Save off | none here | – | – | 0 | Changed<br>small · controls |
| `clients: clients/ClientBillingSchedule` | Billing schedule | 768 | 0/0/0 | 0/0/0 | toast; Save | Save, sticky | – | DatePicker ×2 | foot 1 | Changed<br>ordinary · form · actions · guard |
| `clients: clients/ClientContractDialog` | Edit contract assignment / Assign contract to client | 448 | 2/5/0 | 0/0/0 | box 1; Save | Save, sticky | h4 ×2 | DatePicker ×2, NumericInput ×2 | foot 1, head 2 | Changed<br>sections · form · actions |
| `clients: clients/ClientLocations` | Edit location / Add new location | 672 | 2/14/0 | 2/3/6 | red border, box 1; Save | Save, sticky | – | – | foot 1, star 3 | Changed<br>ordinary · form · actions |
| `clients: clients/ClientsImportDialog` | Import clients | 1024 | 0/0/0 | 0/0/1 | box 2; typing + Save off | other file, sticky | h3 ×2 | – | foot 1, head 2, err 1 | Changed<br>sections · controls · heading |
| `clients: clients/contact-groups/ContactGroupFormDialog` | Edit contact group / Create contact group | 768 | 4/3/0 | 1/0/0 | toast; Save + Save off | Save, body | h4 | – | head 1, foot 1 | Changed<br>ordinary · form · actions |
| `clients: clients/MergeClientsDialog` † | Merge a client into this one | 672 | 2/0/4 | 0/0/0 | red border, toast; server + Save off | wizard, Cancel last, body | – | DatePicker | label 4, foot 1 | Changed<br>ordinary |
| `clients: clients/QuickAddClient` | Add new client | 768 | 1/14/0 | 0/0/2 | field 9, box 4, toast; leaving + Save + Save off | named, sticky | – | – | foot 1, err 11 | Changed<br>sections · form · actions |
| `clients: contacts/ContactsImportDialog` † | Import contacts | 1024 | 0/0/0 | 0/0/4 | box 2; typing + Save off | other file, sticky | h3 ×2 | – | foot 1, head 2, err 1 | Changed<br>sections · controls · heading |
| `clients: contacts/QuickAddContact` | Add new contact | 768 | 0/6/0 | 2/0/4 | field 4, box 3; leaving + Save | named, sticky | h2, h4 | – | head 2, foot 1, err 4 | Changed<br>sections · form · actions |
| `clients: interactions/QuickAddInteraction` | Edit interaction / New interaction | 768 | `FormField` | `required` | field, pinned box | FormActions, sticky | – | rich text, DateTimePicker ×2, NumericInput ×2 | 0, done in card 2 | Existing<br>ordinary · form · actions |
| `documents: FolderManager` | Create new folder | 768 | 0/0/1 | 0/0/0 | – | named, sticky | – | – | foot 1, head 1, label 1 | Changed<br>ordinary · form · actions |
| `documents: FolderSelectorModal` |  | 768 | 0/0/1 | 0/0/0 | box 1, toast; Save + Save off | named, sticky | h4 | – | foot 3, head 2, label 1, err 1 | Changed<br>ordinary · form · actions |
| `documents: kb/KBImportDialog` | Import articles | 512 | 0/0/2 | 0/0/0 | box 1, toast; server | named, Cancel middle, sticky | – | – | foot 1, err 1, label 2 | Changed<br>ordinary · fields |
| `documents: ShareLinkDialog` | Share link | 768 | 1/4/0 | 0/0/0 | toast; server + Save off | Close only, body | – | DateTimePicker, NumericInput | foot 1 | Changed<br>ordinary · form · actions |
| `ee workflows: automation-hub/CreateWorkflowDialog` | Create new workflow | 512 | 1/0/1 | 0/0/0 | field 1; Save | named, sticky | – | – | foot 1, err 1, label 1 | Changed<br>small · form · actions |
| `ee workflows: automation-hub/EventsCatalogV2` † | Event details; Payload schema; Metrics · …; Simulate · …; Define custom event | 896 (4), 768 | 9/0/1 | 2/1/0 | box 2, toast; Save + Save off | Close only, sticky (3); named, sticky (2) | – | DateTimePicker, DatePicker ×3, NumericInput | label 1, star 1, foot 5 | Changed<br>custom<br>custom<br>custom · fields<br>ordinary · form · actions · guard<br>ordinary · form · actions |
| `ee workflows: automation-hub/WorkflowScheduleDialog` † | Edit schedule / Create schedule | 1024 | 9/0/7 | 2/5/0 | field 4, box 5; Save | Save, sticky | – | DateTimePicker ×2, DatePicker, TimePicker, NumericInput ×2 | star 5, err 7, label 7, foot 1 | Changed<br>sections · form · actions |
| `ee: billing/MarketplaceBillingIssueQueueTab` | Acknowledge billing issue / Resolve billing issue; Map subject — … / Map offer — … / Map subject | 512 (2) | 0/4/0 | 2/0/0 | box 1; Save + Save off | Save, sticky (2) | – | – | foot 2 | Changed<br>small · form · actions<br>small · form · actions |
| `ee: chat/QuickAskOverlay` | (from data) | 896 | 0/0/0 | 0/0/0 | – | named, body | – | – | 0 | Changed<br>custom · controls |
| `ee: credentials/CredentialFormDialog` † | Edit password / New password | 512 | 1/11/0 | 0/0/0 | box 1; Save + Save off | FormActions, sticky | – | NumericInput | 0 | Changed<br>ordinary |
| `ee: credentials/CredentialRestrictDialog` | Password access | 512 | 2/0/0 | 0/0/0 | box 1; Save + Save off | Save, sticky | – | – | foot 1 | Changed<br>ordinary · fields |
| `ee: layout/RightSidebarContent` | Rename chat | 448 | 1/0/0 | 0/0/0 | red border, box 1; server | FormActions, sticky | – | – | err 1 | Changed<br>small · form · actions |
| `ee: licensing/ReduceLicensesModal` | Remove licenses | 500 | 0/3/0 | 0/0/0 | red border, box 1, toast; Save + Save off | wizard, sticky | – | NumericInput | foot 1 | Changed<br>small · fields · label |
| `ee: marketplace/MarketplacePricingPoliciesPanel` | New version for … / Create pricing policy | 512 | 1/10/0 | 4/0/0 | box 2, toast; Save | Save, sticky | – | **browser date**, NumericInput, CurrencyInput | foot 1, date 1 | Changed<br>ordinary · form |
| `ee: marketplace/ProductMarketplacePanel` † | Link supplier offer; Record manual wholesale cost — … | 512, 448 | 0/18/0 | 5/0/0 | box 2, toast; Save + Save off | Save, sticky (2) | – | **browser date** ×2, CurrencyInput | date 2, foot 2 | Changed<br>ordinary · form<br>ordinary · form · actions |
| `ee: service-principals/ServicePrincipalDialog` | Edit service principal / New service principal | 768 | 6/2/0 | 1/0/0 | box 1, toast; Save | FormActions, sticky | – | NumericInput ×2 | err 1 | Changed<br>ordinary · form · actions |
| `ee: service-principals/ServicePrincipalKeysDialog` | API keys for … | 768 | 1/0/0 | 0/0/0 | toast; server | none here | – | – | 0 | Changed<br>ordinary · fields |
| `ee: settings/account/CancellationFeedbackModal` | Cancel subscription? | 576 | 2/0/0 | 0/0/0 | box 1, toast; Save | delete, sticky | – | – | foot 1 | Changed<br>small · fields |
| `ee: settings/integrations/entra/EntraDiagnosticsDialog` † | Entra diagnostics | 896 | 3/0/0 | 0/0/0 | red border, box 1; server | named, sticky | – | – | foot 1, err 1 | Changed<br>custom · fields |
| `ee: settings/integrations/entra/EntraMappingRemapDialog` | Remap … | 576 | 1/2/0 | 0/0/0 | box 2; Save | named, sticky | – | – | foot 1, err 2 | Changed<br>small or ordinary with records · fields |
| `ee: settings/integrations/entra/EntraMappingUnmapDialog` | Unmap … | 576 | 1/1/0 | 0/0/0 | box 1; Save | delete, sticky | – | – | foot 1, err 1 | Changed<br>small or ordinary with records · fields |
| `ee: settings/integrations/entra/EntraSharedDirectoryEditorDialog` † | Manage clients for … | 896 | 0/9/0 | 0/0/0 | box 1; Save + Save off | Save, sticky | – | – | foot 1, err 1 | Changed<br>custom · fields |
| `ee: settings/integrations/EntraCippConnectDialog` | Reconnect CIPP / Connect CIPP | 768 | 0/6/0 | 0/0/0 | box 2; Save + Save off | named, sticky | – | – | foot 1, head 1 | Changed<br>ordinary · fields |
| `ee: settings/integrations/MarketplaceIntegrationSettings` | Add marketplace connection; Add source — … / Add source | 512, 448 | 0/9/0 | 6/0/0 | box 1; Save + Save off | Save, sticky; named, sticky | – | – | foot 2 | Changed<br>ordinary · form · actions<br>small · form · actions |
| `ee: settings/integrations/salesbuildr/SalesbuildrMappingManager` | Link … | 768 | 0/0/0 | 0/0/0 | box 2; Save | Close only, sticky | – | – | foot 1 | Changed<br>ordinary · form |
| `ee: settings/integrations/salesbuildr/SalesbuildrOpportunityConflictDialog` | Review … | 768 | 3/0/0 | 1/0/0 | box 1; server + Save off | named, sticky | – | – | foot 1 | Changed<br>ordinary · form · actions · guard |
| `ee: settings/integrations/UniFiCredentialsPanel` † | Replace key: …; Rename key | 768 (2) | 0/4/3 | 0/0/0 | box 1; server + Save off | named, body (2) | – | – | label 3, foot 2 | Changed<br>ordinary · form · actions<br>ordinary · form · actions |
| `ee: settings/policy/PolicyManagement` † | Create authorization bundle | 512 | 3/0/10 | 0/0/0 | box 1; Save + Save off | named, sticky | – | – | label 10, foot 1 | Changed<br>ordinary · form · actions |
| `ee: workflow-designer/expression-editor/ExpressionEditorField` † | Edit expression | 896 | 0/1/0 | 0/0/0 | box 2; parent | Close only, sticky | – | – | err 2, foot 1 | Changed<br>custom |
| `ee: workflow-designer/mapping/InputMappingEditor` † | Edit … | 896 | 0/0/0 | 0/0/0 | field 1, box 1; typing + Save | Save, sticky | – | NumericInput | foot 1, err 2 | Changed<br>custom · form · actions · guard |
| `ee: workflow-designer/WorkflowRunDialog` † | Run workflow | 896 | 8/0/3 | 2/1/0 | field 1, box 2, toast; Save + Save off | named, sticky | – | DateTimePicker, DatePicker, NumericInput | label 3, star 1, foot 1, err 2 | Changed<br>custom · fields |
| `ee: workflow-designer/WorkflowRunList` † |  |  | 1/0/0 | 0/0/0 | toast; server + Save off |  | – | – | 0 | Existing · child |
| `ee: workflow-run-studio/WorkflowRunDetailsPanel` |  |  | 3/0/0 | 0/0/0 | red border, box 10, toast; server |  | – | – | err 10 | Existing · child |
| `ee: workflows/createFromTicket/CreateWorkflowFromTicketDialog` | Create workflow from ticket | 512 | 6/0/0 | 1/0/0 | box 1; Save | named, sticky | legend | – | foot 1 | Changed<br>ordinary · form · actions |
| `integrations: accounting-mappings/AccountingMappingDialog` | (from data) | 768 | 0/6/0 | 5/0/0 | box 1; Save | Save, sticky | – | – | foot 1, err 1 | Changed<br>ordinary · form · actions |
| `integrations: email/admin/EmailSenderRoutingCards` † | Add sender | 768 | 0/7/1 | 0/0/0 | field 2, box 1; Save + Save off | named, sticky | – | – | foot 1, err 3, label 1 | Changed<br>ordinary · form · actions |
| `integrations: email/admin/OutboundEmailDiagnosticsDialog` | Outbound email diagnostics | 896 | 0/2/0 | 0/0/0 | field 1, box 3; server | Close only, sticky | – | – | foot 1, err 2 | Changed<br>custom · fields |
| `integrations: settings/integrations/MicrosoftEmailSetupDialog` | Set up Microsoft | 672 | 0/8/0 | 0/0/0 | box 1; server + Save off | wizard, sticky | – | – | foot 1 | Changed<br>ordinary · fields · label |
| `integrations: settings/integrations/MicrosoftProfileFormDialog` | Create Microsoft app registration / Edit Microsoft app registration | 768 | 2/5/0 | 0/0/0 | box 1; Save | Save, sticky | – | – | foot 1 | Changed<br>ordinary · form · actions · label |
| `integrations: settings/integrations/RmmAlertAutomationSettings` † | (from data) (2) | 672, 576 | 3/25/2 | 0/0/2 | field 1, box 1; Save + Save off | Save, sticky (2) | – | DateTimePicker ×2, TimePicker ×2, NumericInput | foot 2, label 2, err 1 | Changed<br>ordinary · form · actions<br>ordinary · form · actions |
| `integrations: settings/integrations/telephony/ThreecxIntegrationSettings` † | Complete contact from 3CX | 768 | 7/8/0 | 1/0/0 | box 1; Save + Save off | Save, body | – | NumericInput | foot 1 | Changed<br>ordinary · form · actions |
| `inventory: ClientStockPoolsSection` |  |  | 1/0/0 | 1/0/0 | toast; Save |  | – | NumericInput | 0 | Changed · fields |
| `inventory: CycleCountsManager` | Start a cycle count; Count — … / Count | 768, 896 | 3/0/0 | 0/0/0 | toast; Save + Save off | named, body; Close only, body | – | NumericInput | foot 2 | Changed<br>ordinary · form · actions<br>custom · form · actions · guard |
| `inventory: ImportOpeningBalances` | Import opening balances | 768 | 2/0/2 | 0/0/0 | box 4, toast; server + Save off | named, sticky | – | – | foot 1, label 2 | Changed<br>ordinary · form · actions · guard · label |
| `inventory: KitManager` † | Create kit | 768 | 11/0/1 | 6/0/0 | box 2, toast; Save + Save off | Save, sticky | – | NumericInput ×2, CurrencyInput ×2 | foot 1, label 1 | Changed<br>ordinary · form · actions |
| `inventory: LoanersManager` | Loan out a unit; Return loaner; Extend loan | 768 (3) | 3/3/1 | 2/0/0 | toast; server + Save off | Save, body (3) | – | DatePicker ×2 | label 1, foot 3 | Changed<br>ordinary · form · actions<br>ordinary · form · actions<br>ordinary · form · actions |
| `inventory: PoLandedCostDialog` | Landed cost — … / Landed cost | 768 | 4/0/0 | 0/0/0 | toast; server | named, body | – | CurrencyInput | foot 1 | Changed<br>ordinary · form · actions · guard |
| `inventory: PurchaseOrdersManager` | Add purchase order; Receive … / Receive purchase order | 768 (2) | 5/1/1 | 2/0/0 | toast; Save | Save, body; Close only, body | – | DatePicker, NumericInput ×2, CurrencyInput | label 1, foot 2 | Changed<br>ordinary · form · actions<br>ordinary · form · actions |
| `inventory: rma/NewWarrantyClaimDialog` | New warranty claim | 768 | 5/0/1 | 2/0/0 | box 1; Save | Save, body | – | – | label 1, err 1, foot 1 | Changed<br>ordinary · form · actions |
| `inventory: rma/RmaWarrantyPanel` † | (from data) | 768 | 23/0/0 | 8/0/0 | toast; server + Save off | Save, body | – | DatePicker, CurrencyInput | foot 1 | Changed<br>ordinary · form · actions |
| `inventory: RmaManager` | Open RMA; Receive return; Send to vendor; RMA … | 768 (4) | 6/0/0 | 3/0/0 | toast; server | Save, body (3); none here | – | – | foot 3 | Changed<br>ordinary · form · actions<br>ordinary · form · actions<br>ordinary · form · actions<br>ordinary |
| `inventory: SalesOrderDetail` | Sales order … / Sales order; Fulfill — … / Fulfill; Confirm vendor shipment — … / Confirm shipment; Create drop-ship PO — … | 896, 768 (3) | 3/0/2 | 0/0/0 | toast; server | named, body (4) | h3 | NumericInput | head 1, foot 4, label 2 | Changed<br>custom · form · actions · label<br>ordinary · form · actions · label<br>ordinary · form · actions<br>ordinary · form · actions |
| `inventory: SalesOrdersManager` | Add sales order | 768 | 4/1/4 | 0/0/0 | toast; server | FormActions, body | – | DatePicker, NumericInput, CurrencyInput | label 4 | Changed<br>ordinary · form · actions |
| `inventory: StockLocationsManager` | Edit location / Add location; Stock at … / Stock | 768 (2) | 5/0/1 | 1/0/0 | toast; server | Save, body; none here | – | – | label 1, foot 1 | Changed<br>ordinary · form · actions<br>ordinary |
| `inventory: StockOverview` † | Receive stock; Stock levels — … | 768 (2) | 5/0/0 | 4/0/0 | field 1, toast; Save | Save, sticky; named, body | – | NumericInput, CurrencyInput | foot 2, err 1 | Changed<br>ordinary · form · actions<br>ordinary |
| `inventory: StockUnitsManager` | Restock a returned unit | 768 | 7/0/1 | 3/0/0 | toast; server | Save, body | – | NumericInput, CurrencyInput | label 1, foot 1 | Changed<br>ordinary · form · actions |
| `inventory: TransfersManager` | Dispatch transfer; Van load list | 768 (2) | 4/0/3 | 2/0/2 | toast; server + Save off | Save, body; named, body | – | NumericInput ×2 | label 3, foot 2 | Changed<br>ordinary · form · actions<br>ordinary · form · actions · guard |
| `inventory: VendorBillsManager` | Add vendor bill; Bill … — … / Bill | 768, 672 | 3/0/0 | 1/0/0 | toast; server | Save, body; Close only, body | – | – | foot 2 | Changed<br>ordinary · form · actions<br>ordinary |
| `inventory: VendorPriceList` | Price list — … / Price list | 768 | 6/0/0 | 0/0/0 | toast; server | Close only, body | – | CurrencyInput, NumericInput | foot 1 | Changed<br>ordinary · form · actions |
| `inventory: VendorsManager` | Edit vendor / Add vendor | 768 | 6/0/0 | 1/0/0 | toast; server + Save off | FormActions, body | – | – | 0 | Changed<br>ordinary · form · actions |
| `jobs: monitoring/ClearJobHistoryButton` | Clear job history | 768 | 2/0/0 | 0/0/0 | field 1, toast; typing | delete, body | – | NumericInput | foot 1 | Changed<br>ordinary · fields |
| `list-views: ListViewSaveDialog` | Save as new view / Manage view | 448 | 2/0/0 | 0/0/0 | field 1; Save | FormActions, sticky | – | – | err 1 | Changed<br>ordinary · form · actions |
| `marketing: CampaignDialog` | Edit campaign / New campaign | 768 | 4/0/0 | 1/0/0 | toast; server + Save off | Save, body | – | DatePicker ×2 | foot 1 | Changed<br>ordinary · form · actions |
| `marketing: CaptureFormDialog` | Edit form / New capture form | 768 | 6/0/0 | 2/0/0 | field 1, toast; server + Save off | Save, body | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `marketing: ChannelDialog` | Edit channel / New channel | 768 | 4/0/0 | 2/0/0 | toast; server + Save off | Save, body | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `marketing: ContentEditorDialog` | Edit content / New content | 672 | 4/0/0 | 1/0/0 | toast; server + Save off | Save, body | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `marketing: CreatePostDialog` | New post | 768 | 3/0/0 | 1/0/0 | toast; server + Save off | named, body | – | DateTimePicker | foot 1 | Changed<br>ordinary · form · actions |
| `marketing: EnrollContactDialog` | Enroll contact | 768 | 1/0/0 | 0/0/0 | toast; server + Save off | named, body | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `marketing: MarkPublishedDialog` | Mark published | 768 | 1/0/0 | 0/0/0 | toast; server | named, body | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `marketing: ReschedulePostDialog` | Reschedule post | 768 | 0/0/0 | 1/0/0 | toast; server + Save off | named, body | – | DateTimePicker | foot 1 | Changed<br>ordinary · form · actions |
| `marketing: SequenceDialog` | Edit sequence / New sequence | 672 | 4/0/0 | 1/0/0 | toast; server + Save off | Save, body | – | NumericInput | foot 1 | Changed<br>ordinary · form · actions |
| `msp-composition: clients/MspClientAssets` | Asset group; New group | 672, 448 | 0/0/2 | 0/0/0 | – | none here; Save, sticky | – | – | foot 1, label 2 | Changed<br>ordinary<br>small · form · actions |
| `msp-composition: reports/ScheduleReportDialog` | Edit scheduled report / Schedule this report | 768 | 12/8/0 | 0/0/0 | box 1; Save | Save, sticky | – | TimePicker | foot 2, err 1 | Changed<br>ordinary · form · actions |
| `msp-composition: tickets/ReceiveEquipmentDialog` † | Equipment received | 448 | 1/4/0 | 0/0/0 | – | named, body | – | – | foot 1 | Changed<br>ordinary |
| `notifications: settings/ApplyEmailBrandingDialog` | Apply branding to templates; Preview: … | 896, 768 | 3/1/0 | 0/0/0 | red border, box 3; server + Save off | named, sticky; Close only, sticky | – | – | err 3, foot 2 | Changed<br>custom · fields · label<br>ordinary |
| `notifications: settings/EmailTemplates` | Standard template: …; Edit custom template: … | 1152, 1472 | 0/8/0 | 3/0/0 | red border, box 1; Save | named, sticky; FormActions, sticky | – | – | err 1, foot 1 | Changed<br>custom · label<br>custom · form · actions · label |
| `notifications: settings/TemplateVariableReference` | Email template variable reference | 896 | 0/0/0 | 0/0/0 | – | Close only, sticky | – | – | foot 1 | Existing<br>custom · controls |
| `opportunities: detail/OpportunityDetailHost` | Link an existing quote; Delete opportunity; Mark won | 768 (3) | 0/5/0 | 0/0/0 | toast; server + Save off | named, body (2); delete, body | – | DatePicker | foot 3 | Changed<br>ordinary · form · actions<br>small<br>ordinary · form · actions |
| `opportunities: dialogs/CompleteActionDialog` | Done. What happens next? | 768 | 3/0/0 | 2/0/0 | – | wizard, sticky | – | DatePicker | foot 1 | Changed<br>ordinary · form · actions |
| `opportunities: dialogs/CreateOpportunityDialog` | New opportunity | 768 | 3/3/0 | 5/0/0 | – | named, sticky | – | DatePicker ×2 | foot 1 | Changed<br>ordinary · form · actions |
| `opportunities: dialogs/DeclareStageDialog` | Evidence for … / Move to … | 768 | 1/0/0 | 0/0/0 | – | Save, body | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `opportunities: dialogs/DraftEditorDialog` | Follow-up draft | 768 | 3/0/0 | 0/0/0 | toast; server + Save off | named, body | – | – | foot 1 | Changed<br>ordinary · form · actions · guard |
| `opportunities: dialogs/EditOpportunityDialog` | Edit opportunity | 768 | 2/0/0 | 3/0/0 | – | FormActions, body | – | DatePicker ×2 | 0 | Changed<br>ordinary · form · actions |
| `opportunities: dialogs/LoseOpportunityDialog` | Mark lost | 768 | 3/0/0 | 1/0/0 | – | delete, body | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `opportunities: dialogs/StepEditorDialog` | Edit step / Add a step | 768 | 4/4/0 | 1/0/0 | – | FormActions, sticky | – | DateTimePicker, DatePicker | 0 | Changed<br>ordinary · form · actions |
| `projects: BulkAddTagsToTasksDialog` | Add tags to selected tasks | 448 | 0/0/0 | 0/0/0 | box 1; server | named, body | – | – | foot 1 | Changed<br>small · form · actions |
| `projects: BulkAssignDialog` | Assign tasks | 448 | 0/0/0 | 0/0/0 | – | named, body | – | – | foot 1 | Changed<br>small · form · actions |
| `projects: BulkMoveTaskDialog` | Move tasks | 512 | 0/0/0 | 0/0/0 | toast; server + Save off | named, body | – | – | foot 1 | Changed<br>small · form · actions |
| `projects: ConvertAdHocToProjectTaskDialog` | Convert to project task | 512 | 0/0/3 | 0/0/0 | toast; server + Save off | wizard, sticky | – | – | foot 1, label 3 | Changed<br>small · form · actions |
| `projects: CreateTaskFromTicketDialog` | Create task from ticket | 512 | 1/0/3 | 0/0/0 | toast; server + Save off | named, sticky | – | – | foot 1, label 3 | Changed<br>ordinary · form · actions |
| `projects: DuplicateTaskDialog` | Duplicate task | 512 | 0/4/0 | 0/0/0 | toast; server + Save off | named, body | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `projects: LinkTicketToTaskDialog` | Link ticket to task | 512 | 0/0/3 | 0/0/0 | toast; server + Save off | named, body | – | – | label 3, foot 1 | Changed<br>small · form · actions |
| `projects: MoveTaskDialog` | Move task | 512 | 0/0/0 | 0/0/0 | toast; server + Save off | named, body | – | – | foot 1 | Changed<br>small · form · actions |
| `projects: PhaseQuickAdd` | Add phase | 672 | 0/0/3 | 0/0/1 | red border, box 1, toast; Save | FormActions, sticky | – | DatePicker ×2 | label 3 | Changed<br>ordinary · form · actions |
| `projects: PhaseTaskImportDialog` † | Projects | 1024 | 1/0/7 | 0/0/0 | box 7; typing + Save off | other file, sticky | h3 ×4, h4 ×2 | – | foot 1, head 6, err 1, label 7 | Changed<br>sections · controls · label · heading |
| `projects: PrefillFromTicketDialog` | Prefill from ticket | 576 | 1/0/5 | 0/0/0 | toast; server + Save off | named, body | – | – | label 5, foot 1 | Changed<br>ordinary · form · actions |
| `projects: project-templates/ApplyTemplateDialog` | Create project from template | 768 | 6/2/5 | 0/0/8 | box 2; Save + Save off | named, sticky | h3 | DatePicker | foot 1, label 5, head 1 | Changed<br>ordinary · form · actions |
| `projects: project-templates/CreateTemplateDialog` | Create template from project | 600 | 6/0/5 | 0/0/4 | toast; Save + Save off | named, sticky | – | – | foot 1, label 5 | Changed<br>ordinary · form · actions · label |
| `projects: project-templates/TemplateStatusManager` | Task status columns | 512 | 0/0/1 | 0/0/0 | toast; server + Save off | Close only, body | h4 | – | label 1, head 1, foot 1 | Changed<br>ordinary · form · actions · guard |
| `projects: project-templates/TemplateTaskForm` | Edit task / Add task | 672 | 0/11/0 | 0/0/2 | red border, box 1, toast; Save + Save off | Save, sticky | h3 ×2 | rich text, NumericInput ×3 | foot 1, err 1, head 2 | Changed<br>sections · form · actions |
| `projects: ProjectMaterialsDrawer` † | Edit product; Review product invoices | 768 (2) | 0/11/1 | 0/0/0 | box 1, toast; Save + Save off | FormActions, sticky; named, Cancel middle, sticky | – | CurrencyInput ×2, NumericInput | err 1, foot 1, label 1 | Changed<br>ordinary · form · actions<br>ordinary · controls · label |
| `projects: ProjectQuickAdd` | Add new project | 600 | 0/0/8 | 0/0/6 | red border, box 1, toast; Save | named, sticky | – | DatePicker ×2, NumericInput | foot 1, label 8 | Changed<br>ordinary · form · actions |
| `projects: ProjectTaskExportDialog` | Projects | 512 | 2/0/0 | 0/0/0 | box 1, toast; server | named, sticky | h3 ×3 | – | foot 1, head 3 | Changed<br>ordinary · fields · heading |
| `projects: RemoveTeamDialog` | Switch team assignment / Remove team assignment | 768 | 0/0/1 | 0/0/0 | – | named, sticky | – | – | foot 1, label 1 | Changed<br>ordinary · form · actions · label |
| `projects: SendStatusUpdateDialog` | Send status update | 672 | 1/0/0 | 0/0/0 | red border, box 1, toast; server + Save off | Save, sticky | h3 | – | foot 1, err 1, head 1 | Changed<br>ordinary · form · actions · guard |
| `projects: settings/projects/TenantProjectTaskStatusSettings` | Edit status / Create status | 768 | 2/0/3 | 1/0/0 | toast; Save + Save off | Save, body | h3, h4 | – | label 3, foot 2, head 2 | Changed<br>ordinary · form · actions<br>small |
| `projects: staging/AddClientItemsDialog` | Projects | 768 | 0/5/0 | 0/0/0 | box 1; Save | named, body | – | NumericInput | foot 1 | Changed<br>ordinary · form · actions |
| `projects: staging/BoxFormDialog` | Edit box … / New box | 768 | 0/5/0 | 0/0/0 | box 1; Save | Save, body | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `projects: staging/PackBoxDialog` | Projects | 768 | 0/0/0 | 0/0/0 | box 1; server + Save off | named, body | – | NumericInput | foot 1 | Changed<br>ordinary · form · actions · guard |
| `projects: staging/ProjectStagingPage` † | Change quantity | 768 | 1/0/0 | 0/0/0 | box 1, toast; server + Save off | FormActions, body | – | NumericInput | 0 | Changed<br>ordinary · form · actions |
| `projects: staging/ReserveStagingDialog` | Projects | 768 | 1/7/0 | 0/0/0 | box 2; server + Save off | named, body | – | NumericInput, CurrencyInput | foot 1 | Changed<br>ordinary · form · actions |
| `projects: staging/StagingBulkPrintDialog` | Projects | 768 | 2/2/0 | 0/0/0 | box 1; server | named, body | – | – | foot 1 | Changed<br>ordinary · fields · label |
| `projects: status-columns/DeleteStatusColumnDialog` | Delete status | 384 | 0/0/0 | 0/0/0 | – | delete, body | – | – | foot 1 | Changed<br>small · fields |
| `projects: TaskForm` † | Add new task / Edit task; Discard changes | 768 (2) | 1/0/13 | 1/0/1 | red border, box 4, toast; Save + Save off | other file, sticky; none here | – | rich text, DatePicker ×2, NumericInput | label 13 | Changed<br>ordinary<br>small |
| `projects: TaskTicketLinks` † | Link existing ticket | 576 | 2/0/5 | 0/0/0 | toast; server + Save off | named, sticky | – | – | foot 1, label 5 | Changed<br>ordinary · form · actions |
| `reference-data: dialogs/ConflictResolutionDialog` | Resolve import conflicts | 768 | 0/0/3 | 0/0/0 | – | named, sticky | h3 | NumericInput | foot 1, head 1, label 3 | Changed<br>ordinary · form · actions · heading |
| `reference-data: dialogs/StatusDialog` | Edit status / Add new status | 512 | 2/0/2 | 2/0/0 | toast; server | Save, sticky | – | NumericInput | foot 1, label 2 | Changed<br>ordinary · form · actions |
| `reference-data: settings/PrioritySettings` † | Edit priority / Add new priority; Import standard priorities | 512 (2) | 0/0/4 | 2/0/0 | toast; Save | Save, sticky; named, sticky | – | NumericInput | foot 2, label 4 | Changed<br>ordinary · form · actions<br>ordinary · form · actions · label |
| `scheduling: schedule/AvailabilitySettings` | Availability settings | 896 | 3/23/0 | 0/0/0 | box 1, toast; Save + Save off | none here | h3 ×7 | TimePicker ×2, NumericInput ×6 | head 7 | Changed<br>sections · form · actions |
| `scheduling: schedule/EntryPopup` † | Appointment request / View entry / Edit entry / Schedule … / New entry | 640 | 7/5/8 | 0/0/10 | box 3, toast; Save + Save off | none here | – | DateTimePicker ×2, DatePicker, NumericInput ×2 | label 8, err 1 | Changed<br>ordinary |
| `scheduling: schedule/sharing/GroupCalendarDialog` | Manage group calendar / New group calendar | 512 | 0/3/0 | 0/0/0 | box 1; Save | Save, Cancel middle, sticky | – | – | foot 1 | Changed<br>small · form · actions · guard |
| `scheduling: settings/time-entry/TimePeriodForm` | Create new time period / Edit time period; Confirm delete | 768 (2) | 2/2/0 | 0/0/0 | box 1; Save + Save off | Save, Cancel middle, sticky; delete, sticky | – | DatePicker ×2 | foot 2, err 1 | Changed<br>ordinary · form<br>small |
| `scheduling: time-management/approvals/ApprovalActions` | Reject time sheet; Request changes | 768 (2) | 1/0/0 | 0/0/0 | – | named, sticky (2) | – | – | foot 2 | Changed<br>ordinary · form · actions<br>ordinary · form · actions |
| `scheduling: time-management/time-entry/time-sheet/AddWorkItemDialog` | Add work item | 768 | 0/0/0 | 0/0/0 | – | none here | – | – | 0 | Changed<br>ordinary |
| `server: co-managed/CoManagedAssignmentField` | MSP assignment | 768 | 2/0/0 | 0/0/0 | field 1; server + Save off | Save, Cancel middle, sticky | – | – | foot 1, err 1 | Changed<br>ordinary · form · actions · guard |
| `server: co-managed/CoManagedDelegatedAdministration` | Approve delegated access; (from data) | 768 (2) | 3/2/0 | 0/0/0 | box 1; server + Save off | Save, sticky; FormActions, sticky | – | – | foot 1 | Changed<br>ordinary · form · actions<br>ordinary · form · actions |
| `server: co-managed/CoManagedHandoffDialog` | (from data) | 768 | 1/0/0 | 1/0/0 | box 2; server + Save off | Save, sticky | – | – | foot 1, err 2 | Changed<br>ordinary · form · actions |
| `server: co-managed/CoManagedThreadDisclosure` | Change thread audience | 768 | 1/0/0 | 0/0/0 | field 1; server + Save off | Save, sticky | – | – | foot 1, err 1 | Changed<br>ordinary · fields |
| `server: layout/VendorSupportDialog` | Submit a ticket to Nine Minds | 768 | 3/0/0 | 2/0/0 | red border; Save | named, body | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `server: search/CommandPalette` | Command palette | 672 | 0/0/0 | 0/0/0 | – | none here | – | – | 0 | Changed<br>ordinary · controls |
| `server: settings/billing/PriceBookImportDialog` | New price book from CSV | 1024 | 0/6/0 | 0/0/0 | box 2; Save + Save off | named, body | h3 | DatePicker | foot 1, head 1 | Changed<br>custom · fields · label · heading |
| `server: settings/billing/PriceBooksTab` | Make price book active again | 768 | 0/2/0 | 0/0/0 | box 1, toast; server + Save off | named, body | h3 ×2 | DatePicker | head 2, foot 1 | Changed<br>ordinary · form · actions · heading |
| `server: settings/general/ChecklistTemplatesSettings` † | Duplicate to client; Edit checklist template / Add checklist template | 768 (2) | 1/9/0 | 1/0/0 | box 3, toast; Save + Save off | named, sticky; Save, sticky | – | – | foot 2 | Changed<br>ordinary · form · actions<br>ordinary · form · actions · label |
| `server: settings/general/ExternalSystemsSettings` | Edit external system / Add external system | 448 | 0/3/0 | 0/0/0 | box 2, toast; Save | FormActions, sticky | – | – | 0 | Changed<br>small · form · actions |
| `server: settings/general/InteractionTypeSettings` | Import standard interaction types; Resolve import conflicts | 768 (2) | 0/0/4 | 0/0/0 | box 1, toast; server | named, sticky (2) | h4 | – | foot 2, label 4, head 1 | Changed<br>ordinary · form · actions · label<br>ordinary · form · actions |
| `server: settings/general/QuickAddInteractionType` | Edit interaction type / Create interaction type | 576 | 0/3/0 | 0/0/0 | red border, box 1; Save | Save, sticky | h4 | NumericInput | foot 1, head 1 | Changed<br>ordinary · form · actions |
| `server: settings/mcp/AllowedDownloadHostsCard` † | Add allowed download host | 768 | 0/2/0 | 0/0/0 | – | named, body | – | – | foot 1 | Changed<br>ordinary · form · actions |
| `server: settings/migrations/MigrationJobsHome` † | Start a migration / Match columns to fields / Upload migration package | 768 | 0/10/0 | 0/0/0 | box 2; Save + Save off | wizard, body | – | – | foot 1 | Changed<br>ordinary · fields |
| `server: settings/migrations/NewExportDialog` | New export | 768 | 0/2/0 | 0/0/0 | box 2; server | named, body | – | – | foot 1 | Changed<br>ordinary · fields · label |
| `server: settings/secrets/SecretDialog` | Edit secret / New secret | 768 | `FormField` | `required` | field, pinned box | FormActions, sticky | – | – | 0, done in card 2 | Existing<br>ordinary · form · actions |
| `server: settings/secrets/SecretsManagement` | Delete secret | 768 | 0/0/1 | 0/0/0 | toast; server + Save off | delete, sticky | – | – | foot 1, label 1 | Changed<br>ordinary · fields |
| `server: settings/security/AdminWebhooksSetup` † | Webhook secret; Edit inbound webhook / Create inbound webhook; Send test request; Signing secret; Edit webhook / Create webhook | 768 (4), 672 | 23/0/6 | 5/1/0 | red border, box 5; Save + Save off | Close only, body (2); Save, body (2); named, body | h3 ×7, h4 ×4, h5 ×3 | NumericInput | foot 5, head 14, label 6, star 1, err 1 | Changed<br>ordinary<br>sections · form · actions<br>ordinary · form · actions<br>ordinary<br>sections · form · actions |
| `sla: BusinessHoursSettings` | Edit schedule / Create schedule; Add holiday | 768 (2) | 0/8/0 | 0/0/8 | box 2, toast; Save + Save off | Save, body (2) | – | TimePicker ×2, DatePicker | 0 | Changed<br>ordinary · form · actions<br>ordinary · form · actions |
| `tickets: BulkAddTagsDialog` | Add tags to selected tickets | 448 | 0/0/0 | 0/0/0 | box 1; server | named, body | – | – | foot 1 | Changed<br>small · form · actions |
| `tickets: BulkAssignTicketsDialog` | Assign selected tickets | 448 | 0/0/0 | 0/0/0 | box 2; Save | named, body | – | – | foot 1 | Changed<br>small · form · actions |
| `tickets: BulkBundleDialog` | Bundle tickets | 672 | 0/0/1 | 0/0/0 | box 1, toast; server + Save off | named, body | – | – | label 1, foot 1 | Changed<br>ordinary · form · actions · guard |
| `tickets: BulkChangeStatusDialog` | Change status for selected tickets | 448 | 1/1/0 | 1/0/0 | box 1; server | Save, body | – | – | foot 1 | Changed<br>small · form · actions |
| `tickets: BulkHandoffDialog` | Hand to client IT / Hand to MSP | 512 | 2/0/0 | 1/0/0 | box 1, toast; Save + Save off | named, sticky | – | – | foot 1 | Changed<br>small · form · actions |
| `tickets: BulkSetDueDateDialog` | Set due date for selected tickets | 448 | 0/0/2 | 0/0/0 | box 1; server | Save, body | – | – | label 2, foot 1 | Changed<br>small · form · actions |
| `tickets: QuickAddCategory` | New category | 768 | `FormField` | `required` | field, pinned box | FormActions, sticky | – | – | 0, done in card 2 | Existing<br>ordinary · form · actions |
| `tickets: QuickAddTicket` | Duplicate ticket #… / New ticket | 768 | `FormField` | `required` | field, pinned box | FormActions, sticky | – | rich text, DateTimePicker | 0, done in card 2 | Existing<br>ordinary · form · actions · guard |
| `tickets: recurring/AddRecurringClientsDialog` | Add clients | 448 | 0/0/0 | 0/0/0 | box 1; server | Close only, sticky | – | – | foot 1 | Changed<br>small · form |
| `tickets: recurring/RecurringClientOverridesDialog` † | Settings for … | 672 | 1/2/0 | 0/0/0 | box 2; Save + Save off | FormActions, sticky | h3 | – | head 1 | Changed<br>sections · form · actions |
| `tickets: settings/BoardsSettings` † | Import standard boards; Resolve import conflicts; ITIL information | 768 (3) | 1/44/3 | 3/1/0 | field 1, box 4, toast; Save + Save off | named, sticky (2); Close only, sticky | h3 ×2, h4 ×5 | NumericInput ×4 | star 1, err 2, foot 3, label 3, head 7 | Changed<br>ordinary · form · actions<br>ordinary · form · actions<br>ordinary · heading |
| `tickets: settings/CategoriesSettings` | Copy categories to another board; Edit category; Import standard categories; Resolve import conflicts | 672, 768 (3) | 0/5/6 | 0/0/4 | box 2, toast; Save + Save off | named, sticky (3); Save, sticky | – | NumericInput | foot 4, label 6 | Changed<br>ordinary · form · actions<br>ordinary · form · actions<br>ordinary · form · actions<br>ordinary · form · actions |
| `tickets: ticket/BatchDuplicateTicketDialog` | Duplicate #… for contacts / Duplicate for contacts | 768 | 2/1/0 | 0/0/0 | box 4; Save + Save off | wizard, sticky | h3 | – | foot 1, err 1, head 1 | Changed<br>ordinary · fields · heading |
| `tickets: ticket/CommentItem` † | Reschedule comment | 448 | 0/2/0 | 0/0/0 | – | Save, sticky | – | rich text, DateTimePicker | editor 1, foot 1 | Changed<br>small · form · actions |
| `tickets: ticket/NewTicketConversationDialog` | New conversation | 448 | 1/1/0 | 0/0/0 | box 1; Save | named, sticky | – | – | foot 1, err 1 | Changed<br>small · form · actions |
| `tickets: ticket/TicketChargeEditDialog` | Edit ticket charge | 448 | 0/2/0 | 1/0/0 | toast; Save + Save off | FormActions, sticky | – | NumericInput | 0 | Changed<br>small · form · actions |
| `tickets: ticket/TicketDetails` † | Close the ticket now?; Change the ticket contact? / Remove the ticket contact?; This ticket can't be closed yet; none | 768 (3), 512 | 1/2/0 | 0/0/0 | toast; Save + Save off | named, body (2); Save, body; delete, body | h2 ×3 | – | foot 4, head 3 | Changed<br>ordinary · form · actions<br>ordinary · form · actions<br>ordinary · form<br>small · form · actions |
| `tickets: ticket/TicketExternalLinksSection` | Edit external link / Add external link | 512 | 0/4/0 | 0/0/0 | box 2; Save | Save, sticky | – | – | err 2, foot 1 | Changed<br>ordinary · form · actions |
| `tickets: ticket/TicketProperties` † | Switch team assignment / Remove team assignment | 768 | 1/0/4 | 0/0/0 | – | delete, sticky | – | – | foot 1, label 4 | Changed<br>ordinary · form · actions |
| `tickets: ticket/TicketResolutionDialog` | Close ticket | 672 | 1/1/0 | 1/0/0 | – | named, sticky | – | rich text | foot 1 | Changed<br>ordinary · form · actions |
| `tickets: ticket/TicketResponsibilityControl` | Hand to client IT | 512 | 2/0/0 | 1/0/0 | toast; server + Save off | named, sticky | – | – | foot 1 | Changed<br>small · form · actions |
| `tickets: TicketExportDialog` | Export tickets | 512 | 1/0/0 | 0/0/0 | box 1, toast; server | named, sticky | h3 ×2 | – | foot 1, head 2 | Changed<br>ordinary · form · actions |
| `tickets: TicketImportDialog` † | Import tickets | 1024 | 0/0/3 | 0/0/0 | box 5; typing + Save off | wizard, sticky | h3 ×4 | – | label 3, foot 1, head 4, err 1 | Changed<br>sections · fields · heading |
| `tickets: TicketingDashboard` † | Move selected tickets; Delete selected tickets | 768 (2) | 0/1/0 | 0/0/0 | box 2, toast; Save + Save off | named, sticky; delete, sticky | – | – | foot 2 | Changed<br>ordinary · form · actions<br>ordinary |
| `user-activities: MoveToGroupSubmenu` | New group | 768 | 0/0/0 | 0/0/0 | – | named, body | – | – | foot 1 | Changed<br>small · form · actions |

#### Forms drawn inside a dialog of another file

| Component | Drawn by | Labels | Required | Validation | Headings | Other fields | Count | Card 3 |
|---|---|---|---|---|---|---|---|---|
| `assets: AssetTagScanLookup` | `LabelFirstAssetIntake` | 1/0/0 | 0/0/0 | – | – | – | 0 | Existing · child |
| `assets: checkouts/HolderPicker` | `CheckOutDialog` | 5/4/0 | 0/0/0 | – | – | – | 0 | Existing · child |
| `assets: groups/AssetGroupDrawer` | `MspClientAssets` | 2/0/3 | 0/0/0 | toast; server | h3 ×2 | – | label 3 | Existing · child |
| `assets: settings/AssetTypeSchemaEditor` | `AssetTypesManager` | 1/5/0 | 0/0/0 | – | – | – | 0 | Existing · child |
| `assets: shared/CustomTypeFieldsPanel` | `QuickAddAsset` | 1/0/1 | 0/0/0 | red border, box 1; parent | – | DatePicker, NumericInput | label 1, err 1 | Changed · fields |
| `billing: contracts/ContractLinePresetPicker` | `AddContractLinesDialog`, `ContractDialog` | 0/10/0 | 0/0/0 | – | – | CurrencyInput ×3, NumericInput ×2 | 0 | Changed · fields |
| `billing: contracts/PrepaidBlockConfigFields` | `CreateCustomContractLineDialog` | 0/11/0 | 0/0/0 | field 1; parent | – | NumericInput ×3, CurrencyInput | err 1 | Changed · fields |
| `billing: contracts/template-wizard/steps/TemplateContractBasicsStep` | `TemplateWizard` | 0/4/0 | 0/0/6 | field 1; parent | h3 | – | err 1 | Changed · fields |
| `billing: contracts/template-wizard/steps/TemplateFixedFeeServicesStep` | `TemplateWizard` | 0/8/0 | 0/0/0 | – | h3 | NumericInput | 0 | Changed · fields |
| `billing: contracts/template-wizard/steps/TemplateHourlyServicesStep` | `TemplateWizard` | 1/4/0 | 0/0/0 | – | h3, h4 | NumericInput ×2 | 0 | Changed · fields |
| `billing: contracts/template-wizard/steps/TemplateProductsStep` | `TemplateWizard` | 0/3/0 | 0/0/0 | – | h3 | NumericInput | 0 | Changed · fields |
| `billing: contracts/template-wizard/steps/TemplateUsageBasedServicesStep` | `TemplateWizard` | 1/3/0 | 0/0/0 | – | h3 | – | 0 | Changed · fields |
| `billing: CreditApplicationUI` | `InvoicePreviewPanel` | 0/2/0 | 0/0/0 | box 1; server + Save off | CardTitle | NumericInput | err 1 | Changed · ordinary · form · fields · actions · guard |
| `billing: service-configurations/FixedServiceConfigPanel` | `TemplateLineServiceForm` | 0/4/0 | 0/0/0 | – | h3 | CurrencyInput | 0 | Changed · fields |
| `billing: service-configurations/ServiceConfigurationPanel` | `ContractLineServiceForm` | 1/0/0 | 0/0/0 | box 1; server | – | – | 0 | Changed · fields |
| `billing: TaxCapFields` | `TaxRateDialog` | 0/2/0 | 0/0/0 | field 1; parent | – | CurrencyInput, NumericInput | err 1 | Changed · fields |
| `clients: contacts/ContactEmailAddressesEditor` | `QuickAddClient`, `QuickAddContact` | 1/7/0 | 0/0/0 | box 1; Save | – | – | 0 | Changed · fields |
| `clients: contacts/ContactLocationsEditor` | `QuickAddContact` | 1/0/2 | 0/0/0 | – | – | – | label 2 | Changed · fields |
| `clients: contacts/ContactPhoneNumbersEditor` | `QuickAddClient`, `QuickAddContact` | 1/3/0 | 0/0/0 | box 1; Save | – | – | 0 | Changed · fields |
| `clients: contacts/ContactPortalTab` | `ContactBentoLayout` | 1/5/0 | 0/0/0 | – | CardTitle ×2, h4 ×2 | – | 0 | Existing · child |
| `clients: interactions/MeetingAttendeesPicker` | `QuickAddInteraction` | `FormField` | – | field | – | – | 0, done in card 2 | Existing · fields |
| `ee calendar: calendar/GoogleCalendarProviderForm` | `CalendarIntegrationsSettings` | 0/4/0 | 0/0/6 | field 3, box 3; Save + Save off | CardTitle ×2, h4 | – | err 3 | Changed · fields |
| `ee calendar: calendar/MicrosoftCalendarProviderForm` | `CalendarIntegrationsSettings` | 0/6/0 | 0/0/6 | field 3, box 2; Save + Save off | CardTitle ×2, h4 | – | err 3 | Changed · fields |
| `ee workflows: automation-hub/WorkflowScheduleTimezonePicker` | `WorkflowScheduleDialog` | 2/0/0 | 0/0/0 | – | – | – | 0 | Existing · child |
| `integrations: settings/integrations/RmmAlertPredicateEditor` | `RmmAlertAutomationSettings` | 0/1/0 | 0/0/0 | – | – | – | 0 | Existing · child |
| `opportunities: dialogs/OpportunityValueFields` | `CreateOpportunityDialog`, `EditValuesDialog` | 4/0/0 | 0/0/0 | – | – | CurrencyInput ×3 | 0 | Changed · fields |
| `projects: ClientPortalConfigEditor` | `ProjectQuickAdd`, `TemplateEditor` | 0/0/7 | 0/0/0 | – | – | – | label 7 | Existing · child |
| `projects: settings/projects/ProjectTaskStatusSettings` | `PhaseListItem` | 0/0/2 | 0/0/0 | toast; server | – | – | label 2 | Changed · fields |
| `projects: TicketSelect` | `PrefillFromTicketDialog`, `TaskTicketLinks`, `SeatTechnicianUsers` | 0/0/1 | 0/0/0 | – | – | – | label 1 | Existing · child |
| `scheduling: time-management/time-entry/time-sheet/WorkItemPicker` | `AddWorkItemDialog` | 3/0/0 | 0/0/0 | field 2, toast; server + Save off | – | DateTimePicker ×2, DatePicker ×2 | err 2 | Changed · fields |
| `server: settings/general/ChecklistRuleMatchers` | `ChecklistTemplatesSettings` | 5/0/1 | 0/0/0 | – | legend | – | label 1 | Existing · child |
| `server: settings/migrations/MigrationConnectForm` | `MigrationJobsHome` | 1/1/0 | 0/0/0 | – | h4 | NumericInput | 0 | Existing · child |
| `server: settings/migrations/MigrationRecordTypePicker` | `MigrationJobsHome` | 1/0/0 | 0/0/0 | – | legend | – | 0 | Existing · child |
| `surveys: templates/TemplateForm` | `TemplateList` | 2/0/1 | 1/0/0 | – | – | – | label 1 | Existing · child |
| `surveys: triggers/TriggerForm` | `TriggerList` | 3/0/3 | 0/0/0 | box 2; server | – | – | label 3 | Existing · child |
| `tags: QuickAddTagPicker` | `QuickAddClient`, `QuickAddContact`, `BulkAddTagsToTasksDialog`, `ProjectQuickAdd`, `BulkAddTagsDialog`, `QuickAddTicket` | 0/0/1 | 0/0/0 | – | – | – | label 1 | Existing · child |
| `tickets: recurring/RecurringFieldGroups` | `RecurringClientOverridesDialog` | 0/6/0 | 0/0/0 | – | – | – | 0 | Changed · fields |
| `tickets: ticket/ClosedMasterChoiceFields` | `BulkBundleDialog`, `TicketDetails` | 0/0/1 | 0/0/0 | – | – | – | label 1 | Changed · child |
| `tickets: ticket/CommentEmailRecipientsControl` | `TicketResolutionDialog` | 2/0/0 | 0/0/0 | box 2; typing | – | – | err 2 | Existing · child |
| `tickets: ticket/ExternalLinkFields` | `TicketTemplateEditor`, `TicketExternalLinksSection` | 0/5/0 | 1/0/0 | – | – | – | 0 | Changed · fields |
| `tickets: ticket/TicketContactGroupField` | `QuickAddTicket` | `FormField` | – | – | – | – | 0, done in card 2 | Existing · child |
| `tickets: ticket/TicketNotificationSuppressionControl` | `BulkAssignTicketsDialog`, `BulkChangePriorityDialog`, `BulkChangeStatusDialog`, `BulkSetDueDateDialog`, `TicketingDashboard`, `TicketDetails`, `TicketResolutionDialog` | 2/0/0 | 0/0/0 | – | – | – | 0 | Existing · child |

#### Dialogs without fields

Only their footer, title and headings need work.

| Dialog | Title | Width | Footer | Headings | Count | Card 3 |
|---|---|---|---|---|---|---|
| `assets: AssetCommandPalette` | Command palette | 672 | none here | – | 0 | Changed<br>ordinary |
| `auth: Alert` | none | 320 | none here | h3 | head 1 | Changed<br>small |
| `auth: SignOutDialog` | Sign out | 768 | named, body | – | foot 1 | Existing<br>ordinary |
| `billing: accounting/ErroredSyncOpsDialog` | Errored … sync operations | 1152 | Close only, body | – | foot 1 | Changed<br>custom |
| `billing: contracts/template-wizard/TemplateWizard` | Create contract template | 896 | other file, sticky | – | foot 1 | Changed<br>sections · form |
| `billing: credits/CreditDetailDialog` | none | 768 | none here | h2, h3 | head 2 | Changed<br>ordinary |
| `billing: payments/AlgaPayDisconnectDialog` | Disconnect AlgaPay? | 448 | delete, sticky | – | foot 1 | Changed<br>small |
| `billing: service-config/ServiceSelectionDialog` | Add services & products to contract line | 896 | named, sticky | – | foot 1, err 1 | Changed<br>custom · form · actions |
| `billing: service-configurations/ConfigurationTypeSelector` | Change configuration type? (2) | 768 (2) | named, body (2) | – | foot 2 | Changed<br>ordinary · form · actions<br>ordinary · form · actions |
| `client-portal: account/ServicesSection` | none | 768 | Close only, body | h3, h4 ×2, h5 | err 2, head 4, foot 1 | Changed<br>ordinary · heading |
| `client-portal: appointments/AppointmentsPage` | Appointment details | 672 | delete, body | – | foot 1 | Changed<br>ordinary |
| `client-portal: assets/ClientDevicesPage` | Asset details | 768 | none here | – | 0 | Existing<br>ordinary |
| `client-portal: billing/ContractLineDetailsDialog` | Contract line details | 768 | Close only, sticky | – | foot 1 | Changed<br>ordinary |
| `client-portal: billing/CreditsSummaryCard` | Credit history | 768 | none here | – | 0 | Existing<br>ordinary |
| `client-portal: billing/InvoiceDetailsDialog` | Invoice details | 768 | named, sticky | – | foot 1, err 1 | Existing<br>ordinary |
| `client-portal: billing/QuoteDetailPage` | Accept quote / Reject quote | 768 | named, sticky | – | err 2, foot 1 | Existing<br>ordinary |
| `client-portal: documents/ClientDocumentsPage` | View | 896 | named, sticky | – | err 3, foot 1 | Existing<br>custom |
| `clients: clients/BillingConfiguration` | Error | 768 | Close only, sticky | – | foot 1, err 1 | Changed<br>ordinary |
| `clients: clients/ClientQuickView` | Manage locations | 768 | none here | – | 0 | Existing<br>ordinary |
| `clients: clients/Clients` | Delete results / Delete selected clients | 768 | delete, body | – | err 1, foot 1 | Existing<br>ordinary |
| `clients: contacts/bento/ContactBentoLayout` | Contact documents; Portal access | 896, 768 | none here (2) | – | 0 | Changed<br>custom<br>ordinary |
| `clients: contacts/BulkPortalInvitationDialog` | Resend client portal invitations / Invite contacts to the client portal | 576 | named, Cancel last, body | – | foot 1 | Changed<br>ordinary |
| `documents: DocumentSelector` | Configuration error; Select documents | 768 (2) | none here; Save, sticky | – | err 1, foot 1 | Changed<br>ordinary<br>ordinary · form · actions |
| `ee calendar: calendar/CalendarIntegrationsSettings` | Add … calendar provider; Edit … calendar provider | 672 (2) | none here (2) | – | 0 | Changed<br>sections<br>sections |
| `ee workflows: workflow/ActionButton` | Confirm action | 768 | named, body | – | foot 1 | Changed<br>ordinary · form · actions |
| `ee: credentials/CredentialLinkDialog` | Attach a password | 512 | Close only, sticky | – | foot 1 | Changed<br>small |
| `ee: credentials/CredentialsScreen` | History | 512 | none here | – | err 1 | Changed<br>ordinary |
| `ee: credentials/EntityCredentialsSection` | (from data) | 768 | none here | – | err 1 | Changed<br>ordinary |
| `ee: integrations/hudu/HuduArticlePicker` | Pick a Hudu article | 672 | none here | – | 0 | Changed<br>ordinary |
| `ee: licensing/LicensePurchaseForm` | Confirm license update | 768 | Save, sticky | h3 | foot 1, head 1 | Changed<br>ordinary · form · actions |
| `ee: service-principals/ServicePrincipalKeyRevealDialog` | API key generated | 768 | none here | – | 0 | Existing<br>ordinary |
| `ee: settings/account/AccountManagement` | … checkout / Add AI Assistant; Disable auto-renew on your Apple subscription first; Upgrade to …; Upgrade to AlgaPSA | 768 (4) | none here (2); wizard, body; named, body | – | foot 4 | Changed<br>ordinary<br>ordinary · form · actions · guard<br>ordinary<br>ordinary |
| `ee: settings/extensions/Extensions` |  | 768 | none here | – | head 1 | Changed<br>ordinary |
| `ee: settings/integrations/entra/EntraDirectConsentDialog` | Before you continue to Microsoft | 768 | wizard, sticky | – | foot 1, head 1 | Changed<br>ordinary · form · actions |
| `ee: settings/integrations/XcitiumDeviceBrowser` | Devices — … | 1152 | named, body | – | foot 1 | Existing<br>custom |
| `ee: workflow-designer/mapping/UpdatePatchSection` | Edit changes | 1024 | Close only, sticky | – | foot 1 | Changed<br>custom |
| `ee: workflow-designer/mapping/WorkflowTextTemplateEditor` | Edit text | 896 | Close only, sticky | – | foot 1 | Changed<br>custom |
| `integrations: email/admin/GmailDiagnosticsDialog` | Gmail delivery diagnostics | 768 | Close only, sticky | – | foot 1, err 1 | Changed<br>ordinary · title bar close only |
| `integrations: email/admin/Microsoft365DiagnosticsDialog` | Microsoft 365 diagnostics / Diagnostics | 768 | Close only, sticky | – | foot 1, err 1 | Changed<br>ordinary · title bar close only |
| `integrations: email/ProviderSetupWizardDialog` | Choose email provider / … configuration | 768 | wizard, sticky | – | foot 1 | Existing<br>ordinary |
| `inventory: UnitHistoryDialog` | Unit history / Unit … | 768 | none here | – | err 1 | Changed<br>ordinary |
| `onboarding: OnboardingWizard` | Set up AlgaDesk / Setup your system | 896 | other file, sticky | – | foot 1 | Existing<br>custom |
| `opportunities: detail/OpportunityDocumentsTile` | Documents | 768 | none here | – | 0 | Changed<br>ordinary |
| `opportunities: dialogs/EditValuesDialog` | Estimated value | 768 | FormActions, body | – | 0 | Changed<br>ordinary · form · actions |
| `opportunities: suggestions/TmOnePagerDialog` | Time & materials, last 12 months | 768 | named, body | – | 0 | Existing<br>ordinary |
| `projects: project-templates/TemplateCreationWizard` | Create new project template | 896 | other file, sticky | – | foot 1 | Existing<br>custom |
| `scheduling: schedule/ScheduleCalendar` | Busy | 384 | Close only, sticky | – | err 1, foot 1 | Changed<br>small |
| `scheduling: schedule/sharing/ShareCalendarDialog` | Share my calendar | 512 | FormActions, sticky | – | 0 | Changed<br>ordinary · actions · guard |
| `scheduling: time-management/time-entry/time-sheet/TimeEntryDialog` | Add new time entry for … / Edit time entry for … / View time entry for … | 768 | FormActions, sticky | – | 0 | Changed<br>ordinary · form · fields in `TimeEntryEditForm` · actions |
| `server: app/msp/_components/CreateServiceRouteClient` | Add new service | 768 | none here | – | 0 | Existing<br>ordinary |
| `server: app/msp/email-logs/EmailLogsClient` | Email log details | 768 | Close only, sticky | – | foot 1, err 1 | Changed<br>ordinary |
| `server: co-managed/CoManagedAcceptanceBoundary` | Decline this relationship? | 768 | none here | – | err 1 | Existing<br>ordinary |
| `server: co-managed/CoManagedAttachmentRemoval` | Remove attachment | 768 | delete, sticky | – | foot 1, err 1 | Existing<br>ordinary |
| `server: co-managed/CoManagedClientRecovery` | Cancel workspace setup? | 768 | none here | – | 0 | Changed<br>ordinary · form · actions |
| `server: co-managed/CoManagedPurchaseReview` | Review co-managed seat purchase; Complete seat purchase | 768 (2) | none here (2) | – | 0 | Existing<br>ordinary<br>ordinary |
| `server: dashboard/MobileAppCard` | (from data) | 512 | none here | – | 0 | Changed<br>small |
| `server: layout/CallInteractionDialog` | Interaction | 512 | named, body | – | foot 1 | Changed<br>ordinary |
| `server: settings/general/SeatTechnicianUsers` | Effective access for … | 768 | Close only, sticky | – | foot 1 | Changed<br>ordinary |
| `surveys: responses/ResponseDetailModal` | Survey response detail | 576 | none here | – | 0 | Changed<br>ordinary |
| `surveys: templates/TemplateList` | Edit survey template / Create survey template | 1152 | none here | – | 0 | Existing<br>custom |
| `surveys: triggers/TriggerList` | Edit survey trigger / Create survey trigger | 768 | none here | – | 0 | Changed<br>ordinary |
| `tickets: BulkChangePriorityDialog` | Change priority for selected tickets | 448 | Save, body | – | foot 1 | Changed<br>small · form · actions |
| `tickets: ticket/bento/DocumentsTile` | none | 768 | none here | – | 0 | Changed<br>ordinary |
| `tickets: ticket/bento/SlaClockDetailDialog` | First response deadline / Resolution deadline | 672 | Close only, sticky | – | foot 1 | Changed<br>ordinary |
| `tickets: ticket/CommentMetadataDebugModal` | Comment metadata | 672 | Close only, body | h3 ×2 | head 2, foot 1 | Changed<br>ordinary · heading |


### Full-page and settings forms (card 4)

#### Settings forms

"Buttons" is "own" when the form saves with buttons of its own, and "–" when it has none or
saves at once.

| Form | Labels | Required | Validation | Buttons | Headings | Other fields | Count |
|---|---|---|---|---|---|---|---|
| `assets: settings/AssetCheckoutSettings` | 6/3/0 | 0/0/0 | box 1, toast; Save | FormActions | SettingsSection | NumericInput ×2 | 0 |
| `auth: settings/policy/PermissionsMatrix` | 0/0/2 | 0/0/0 | box 1, toast; Save + Save off | own | SettingsSection | – | label 2, err 1 |
| `billing: accounting/QboOnboardingWizard` | 1/3/0 | 0/0/0 | box 3; server + Save off | – | SettingsSection ×3 | DatePicker ×2 | 0 |
| `billing: accounting/QboSyncHealthPanel` | 2/3/0 | 0/0/0 | box 6; server + Save off | – | SettingsSection | – | 0 |
| `billing: settings/billing/CreditDrawdownSettings` | 4/2/0 | 0/0/0 | toast; server | – | – | – | 0 |
| `billing: settings/billing/CreditExpirationSettings` | 1/2/0 | 0/0/0 | toast; server | – | – | NumericInput | 0 |
| `billing: settings/billing/DefaultPaymentTermsSettings` | 1/1/0 | 0/0/0 | toast; Save | FormActions | – | – | 0 |
| `billing: settings/billing/PaymentTermEditor` | 1/1/2 | 0/0/0 | box 1; Save | FormActions | – | DatePicker, NumericInput | label 2, err 1 |
| `billing: settings/billing/QuoteSettings` | 0/1/0 | 0/0/0 | toast; Save + Save off | FormActions | – | NumericInput | 0 |
| `billing: settings/billing/RenewalAutomationSettings` | 0/3/0 | 0/0/0 | toast; server + Save off | FormActions | – | – | 0 |
| `billing: settings/billing/ZeroDollarInvoiceSettings` | 2/1/0 | 0/0/0 | toast; server | – | – | – | 0 |
| `client-portal: profile/ClientProfile` | 0/6/0 | 0/0/0 | box 1, toast; Save | FormActions | SettingsSection ×2 | – | 0 |
| `client-portal: settings/ClientDetailsSettings` | 0/1/0 | 0/0/0 | box 1, toast; Save | FormActions | SettingsSection ×3 | – | 0 |
| `client-portal: settings/ClientPasswordChangeForm` | 0/3/0 | 3/0/0 | box 1; Save | own | CardTitle | – | err 1 |
| `client-portal: settings/ClientUserDetails` | 0/0/7 | 1/0/0 | box 2; Save + Save off | FormActions | h2 | – | err 2, label 7 |
| `client-portal: settings/VisibilityGroupsSettings` | 6/3/0 | 0/0/0 | – | own | SettingsSection | – | 0 |
| `documents: settings/DocumentTemplatesSettings` | 0/0/0 | 0/0/0 | toast; server | FormActions | – | – | 0 |
| `ee: settings/account/AiUsageSection` | 1/2/0 | 0/0/0 | toast; server | own | SettingsSection ×7, h4 | NumericInput | 0 |
| `ee: settings/billing/PaymentSettings` | 0/6/0 | 2/0/0 | toast; server | own | CardTitle ×2 | NumericInput | 0 |
| `ee: settings/billing/PaymentSettingsConfig` | 0/7/0 | 0/0/0 | toast; server | own | h3 | NumericInput | 0 |
| `ee: settings/billing/StripeImportChoice` | 4/0/0 | 0/0/0 | – | – | – | – | 0 |
| `ee: settings/billing/StripeImportReview` | 2/0/1 | 0/0/0 | box 1, toast; Save + Save off | – | – | – | label 1 |
| `ee: settings/email/ManagedEmailSettings` | 3/10/0 | 0/0/0 | field 1, box 1, toast; Save + Save off | own | SettingsSection ×5 | NumericInput | err 2 |
| `ee: settings/extensions/ExtensionSettings` | 1/6/0 | 0/2/0 | box 1, toast; Save + Save off | FormActions | SettingsSection ×4 | NumericInput | star 2, err 1 |
| `ee: settings/extensions/InstallerPanel` | 0/3/0 | 0/0/0 | box 1, toast; server + Save off | – | SettingsSection | – | 0 |
| `ee: settings/integrations/Action1IntegrationSettings` | 1/4/0 | 0/0/0 | box 1; server + Save off | own | SettingsSection ×3 | NumericInput | 0 |
| `ee: settings/integrations/DattoRmmIntegrationSettings` | 3/11/0 | 0/0/0 | box 2; Save + Save off | own | SettingsSection ×6 | – | err 1 |
| `ee: settings/integrations/entra/EntraScheduleTab` | 1/0/0 | 0/0/0 | box 1; Save + Save off | own | – | – | err 1 |
| `ee: settings/integrations/entra/FieldSyncRules` | 3/0/1 | 0/0/0 | box 1; Save + Save off | own | – | – | err 1, label 1 |
| `ee: settings/integrations/entra/ManagedTenantUserFilterPanel` | 0/0/3 | 0/0/0 | field 1; Save + Save off | own | h4, legend | – | label 3, err 1 |
| `ee: settings/integrations/entra/MicrosoftAppRegistrationPicker` | 0/0/1 | 0/0/0 | box 2; Save | own | – | – | err 2, label 1 |
| `ee: settings/integrations/hudu/HuduContactSyncManager` | 1/3/0 | 0/0/0 | box 1; Save | own | SettingsSection ×2 | – | 0 |
| `ee: settings/integrations/hudu/HuduKbSyncManager` | 1/3/0 | 0/0/0 | box 1; Save | own | SettingsSection ×2 | – | 0 |
| `ee: settings/integrations/hudu/HuduSyncAutomationManager` | 1/0/0 | 0/0/0 | box 1; server | – | SettingsSection | – | 0 |
| `ee: settings/integrations/HuduIntegrationSettings` | 0/2/0 | 0/0/0 | field 1, box 1; server | – | SettingsSection | – | 0 |
| `ee: settings/integrations/HuntressIntegrationSettings` | 2/11/0 | 0/0/0 | box 3; server + Save off | own | SettingsSection ×4 | NumericInput | 0 |
| `ee: settings/integrations/LevelIoIntegrationSettings` | 0/6/0 | 0/0/0 | box 1; Save + Save off | own | SettingsSection ×4 | – | 0 |
| `ee: settings/integrations/NinjaOneIntegrationSettings` | 0/3/0 | 0/0/0 | box 2; Save + Save off | own | SettingsSection ×2, h3 | – | 0 |
| `ee: settings/integrations/salesbuildr/SalesbuildrIntakeSettings` | 6/1/0 | 2/0/0 | – | – | – | – | 0 |
| `ee: settings/integrations/salesbuildr/SalesbuildrOrdersTable` | 0/1/0 | 0/0/0 | box 2; server | – | SettingsSection | – | err 1 |
| `ee: settings/integrations/salesbuildr/SalesbuildrSyncSettings` | 5/8/0 | 0/0/0 | box 1; Save | own | SettingsSection | – | 0 |
| `ee: settings/integrations/SalesbuildrIntegrationSettings` | 0/2/0 | 0/0/0 | box 3; Save + Save off | own | SettingsSection | – | 0 |
| `ee: settings/integrations/StripeConnectionSettings` | 0/2/0 | 2/0/0 | toast; Save | own | SettingsSection ×2 | – | 0 |
| `ee: settings/integrations/TaniumIntegrationSettings` | 1/3/0 | 0/0/0 | box 1; Save + Save off | own | SettingsSection ×2 | – | 0 |
| `ee: settings/integrations/UniFiIntegrationSettings` | 0/1/0 | 0/0/0 | box 2; Save + Save off | own | SettingsSection ×3 | NumericInput | 0 |
| `ee: settings/integrations/XcitiumIntegrationSettings` | 0/2/0 | 0/0/0 | box 1; server + Save off | own | SettingsSection ×2 | – | 0 |
| `ee: settings/profile/ConnectSsoClient` | 0/3/0 | 1/0/0 | box 3; Save | own | SettingsSection ×3, h3 | – | 0 |
| `ee: settings/security/LoginPolicySettings` | 3/0/0 | 0/0/0 | box 3; server | – | SettingsSection | – | 0 |
| `ee: settings/security/ScimProvisioningSettings` | 1/1/0 | 0/0/0 | – | – | SettingsSection ×7 | – | 0 |
| `ee: settings/security/SsoBulkAssignment` | 4/2/0 | 0/0/0 | – | – | SettingsSection ×3 | – | 0 |
| `ee: settings/security/SsoBulkAssignmentForm` | 0/2/0 | 0/0/0 | box 1; server + Save off | – | – | – | 0 |
| `integrations: email/admin/EmailSettings` | 4/8/0 | 0/0/0 | field 1, box 2; Save + Save off | FormActions | SettingsSection ×2 | NumericInput ×2 | err 3 |
| `integrations: settings/integrations/GoogleIntegrationSettings` | 1/6/0 | 0/0/0 | box 1; Save | FormActions | SettingsSection ×3 | – | 0 |
| `integrations: settings/integrations/KeycloakSsoSettings` | 0/4/0 | 0/0/0 | box 1; Save | own | SettingsSection | – | 0 |
| `integrations: settings/integrations/MicrosoftIntegrationSettings` | 1/0/0 | 0/0/0 | box 2; server | own | SettingsSection ×4 | – | 0 |
| `integrations: settings/integrations/MspSsoLoginDomainsSettings` | 0/2/0 | 0/0/0 | – | own | – | – | 0 |
| `integrations: settings/integrations/QboIntegrationSettings` | 1/5/0 | 0/0/0 | box 3; Save + Save off | own | SettingsSection ×6 | – | err 1 |
| `integrations: settings/integrations/QuickBooksDesktopIntegrationSettings` | 2/2/0 | 2/0/0 | box 1; Save | own | SettingsSection ×6 | – | 0 |
| `integrations: settings/integrations/RmmDeviceSyncSettings` | 1/1/0 | 0/0/0 | box 3; Save + Save off | own | SettingsSection | NumericInput | err 1 |
| `integrations: settings/integrations/TacticalRmmIntegrationSettings` | 0/10/0 | 0/0/0 | box 2; Save + Save off | own | SettingsSection ×7 | – | err 1 |
| `integrations: settings/integrations/TeamsIntegrationSettings` | 1/3/5 | 0/0/0 | box 13; Save + Save off | own | SettingsSection ×4 | – | label 5 |
| `integrations: settings/integrations/telephony/TeamsPhoneIntegrationSettings` | 1/0/0 | 0/0/0 | – | – | SettingsSection | – | 0 |
| `integrations: settings/integrations/telephony/YeastarIntegrationSettings` | 1/6/0 | 0/0/0 | box 2; Save + Save off | – | SettingsSection ×4 | – | 0 |
| `integrations: settings/integrations/telephony/ZoomPhoneIntegrationSettings` | 2/3/0 | 0/0/0 | – | – | SettingsSection | – | 0 |
| `integrations: settings/integrations/XeroCsvClientSyncPanel` | 2/1/0 | 0/0/0 | box 3; server | – | SettingsSection | – | 0 |
| `integrations: settings/integrations/XeroCsvIntegrationSettings` | 0/2/0 | 0/0/0 | box 1; Save | own | SettingsSection ×8, h4 ×3 | – | 0 |
| `integrations: settings/integrations/XeroIntegrationSettings` | 0/4/0 | 0/0/0 | red border, box 6; Save + Save off | own | SettingsSection ×5 | – | err 2 |
| `notifications: settings/EmailBrandingPanel` | 3/3/0 | 0/0/0 | red border, box 1; Save + Save off | own | SettingsSection | – | err 1 |
| `notifications: settings/EmailNotificationPreferences` | 0/2/0 | 0/0/0 | – | – | – | – | 0 |
| `notifications: settings/InternalNotificationCategories` | 0/0/0 | 0/2/0 | box 1, toast; Save + Save off | FormActions | SettingsSection | – | err 1, star 2 |
| `notifications: settings/InternalNotificationPreferences` | 0/2/0 | 0/0/0 | box 1; server + Save off | – | – | – | err 1 |
| `notifications: settings/NotificationCategories` | 0/0/0 | 0/2/0 | box 1, toast; Save + Save off | FormActions | SettingsSection | – | err 1, star 2 |
| `notifications: settings/NotificationSettings` | 2/0/0 | 0/0/0 | box 1, toast; Save | FormActions | SettingsSection | – | err 1 |
| `reference-data: settings/NumberingSettings` | 0/6/0 | 0/0/0 | box 1; Save | FormActions | SettingsSection | NumericInput ×3 | 0 |
| `scheduling: settings/time-entry/TimePeriodSettings` | 0/20/0 | 0/0/12 | red border, box 3; Save | FormActions | SettingsSection | NumericInput ×10 | 0 |
| `server: app/msp/settings/opportunities/OpportunitiesSettingsBody` | 7/1/0 | 0/0/0 | toast; server | FormActions | SettingsSection ×4 | NumericInput ×4, CurrencyInput | 0 |
| `server: app/msp/settings/opportunities/OpportunityStepTemplatesSettings` | 0/2/0 | 0/0/0 | field 1, box 1, toast; Save | FormActions | – | NumericInput | err 1 |
| `server: settings/general/AppearanceSettings` | 1/5/0 | 0/0/0 | toast; server + Save off | – | SettingsSection ×4 | – | 0 |
| `server: settings/general/ClientPortalDomainSettings` | 1/3/0 | 0/0/0 | box 1, toast; Save + Save off | own | SettingsSection ×2 | – | 0 |
| `server: settings/general/ClientPortalSettings` | 16/15/0 | 0/0/0 | toast; server + Save off | own | SettingsSection ×3 | – | 0 |
| `server: settings/general/CollapsiblePasswordChangeForm` | 0/3/0 | 3/0/0 | box 1; Save | own | – | – | err 1 |
| `server: settings/general/ExperimentalFeaturesSettings` | 1/0/0 | 0/0/0 | toast; Save + Save off | FormActions | SettingsSection | – | 0 |
| `server: settings/general/GeneralSettings` | 1/0/1 | 0/0/0 | toast; server + Save off | own | SettingsSection ×3 | – | label 1 |
| `server: settings/general/MspLanguageSettings` | 2/2/0 | 0/0/0 | toast; server | – | SettingsSection | – | 0 |
| `server: settings/general/TeamDetails` | 0/3/0 | 0/0/0 | – | FormActions | h2 | – | 0 |
| `server: settings/general/TicketNumberingSettings` | 0/5/0 | 0/0/0 | box 1; Save | FormActions | h3 | NumericInput ×3 | 0 |
| `server: settings/general/UserDetails` | 1/0/9 | 1/0/0 | box 2, toast; Save + Save off | FormActions | – | TimePicker ×2, NumericInput | err 2, label 9 |
| `server: settings/general/UserManagement` | 2/6/1 | 0/3/0 | field 3, box 1, toast; leaving + typing + Save + Save off | – | SettingsSection ×2 | – | star 3, err 3, label 1 |
| `server: settings/mcp/McpEventsCard` | 1/0/0 | 0/0/0 | – | – | SettingsSection | – | 0 |
| `server: settings/mcp/McpServerSettings` | 1/12/0 | 1/0/0 | – | – | SettingsSection ×3 | – | 0 |
| `server: settings/migrations/MigrationConfigurePanel` | 0/6/0 | 0/2/0 | box 2; Save + Save off | own | h3, h4 ×5, h5 ×3 | – | star 2 |
| `server: settings/migrations/MigrationPullPanel` | 1/1/0 | 0/0/0 | box 4; server | – | h3, legend, h4 | **browser date** | date 1 |
| `server: settings/migrations/TenantImportPanel` | 2/0/0 | 0/0/0 | box 3; server + Save off | – | h3 | – | 0 |
| `server: settings/profile/ApiKeysSetup` | 0/2/0 | 0/0/0 | toast; server + Save off | – | SettingsSection ×2 | DateTimePicker | 0 |
| `server: settings/profile/UserProfile` | 1/4/0 | 0/0/3 | field 4, box 2, toast; leaving + Save | FormActions | SettingsSection ×2 | – | err 6 |
| `server: settings/security/UserRoleAssignment` | 2/0/0 | 0/0/0 | toast; server + Save off | – | SettingsSection | – | 0 |
| `sla: EscalationManagerSettings` | 0/0/0 | 0/0/0 | box 1, toast; Save | FormActions | SettingsSection | – | 0 |
| `sla: SlaPauseSettings` | 2/1/0 | 0/0/0 | red border, box 1, toast; Save + Save off | FormActions | SettingsSection ×2 | – | err 1 |
| `tickets: settings/BoardNotificationRuleCard` | 0/25/0 | 0/0/0 | – | – | – | NumericInput ×3 | 0 |
| `tickets: settings/DisplaySettings` | 5/0/0 | 0/0/0 | toast; server | FormActions | SettingsSection ×3 | – | 0 |
| `users: settings/PasswordChangeForm` | 0/3/0 | 3/0/0 | box 1; Save | own | SettingsSection | – | err 1 |

#### Other forms

| Form | Labels | Required | Validation | Buttons | Headings | Other fields | Count |
|---|---|---|---|---|---|---|---|
| `assets: AssetForm` | 10/0/47 | 2/0/0 | field 1, box 5, toast; Save + Save off | own | – | DatePicker ×2, NumericInput ×8, CurrencyInput | err 5, label 47 |
| `assets: custody/CustodyFields` | 0/8/0 | 0/0/0 | – | – | – | DatePicker, NumericInput | 0 |
| `auth: ClientLoginForm` | 0/2/0 | 2/0/0 | box 1; Save + Save off | own | – | – | 0 |
| `auth: MspLoginForm` | 1/2/0 | 2/0/0 | box 1; Save + Save off | own | – | – | 0 |
| `auth: RegisterForm` | 0/2/0 | 2/2/0 | red border, box 3; leaving + Save | own | – | – | star 2, err 1 |
| `billing: accounting/QboItemImportStep` | 1/4/0 | 0/0/0 | box 2; server + Save off | – | – | – | 0 |
| `billing: contract-lines/FixedContractLineConfiguration` | 0/9/0 | 1/0/8 | box 2; Save | FormActions | CardTitle ×2, h3 ×2 | CurrencyInput | 0 |
| `billing: contract-lines/FixedContractLinePresetConfiguration` | 0/6/0 | 1/0/4 | box 2; Save | FormActions | CardTitle ×2, h3 ×2 | CurrencyInput | 0 |
| `billing: contract-lines/HourlyContractLinePresetConfiguration` | 0/4/0 | 1/0/4 | box 3; Save | FormActions | CardTitle ×2, h3 | NumericInput ×2 | 0 |
| `billing: contract-lines/HourlyContractLinePresetServicesList` | 1/0/1 | 0/0/0 | box 1, toast; Save | own | h4 ×2 | CurrencyInput | label 1 |
| `billing: contract-lines/ServiceBucketConfigForm` | 0/3/0 | 0/0/0 | field 2; parent | – | – | NumericInput, CurrencyInput | err 2 |
| `billing: contract-lines/ServiceUsageConfigForm` | 0/4/0 | 0/3/0 | field 3; parent | – | – | CurrencyInput, NumericInput | star 3, err 3 |
| `billing: contract-lines/UsageContractLineConfiguration` | 0/4/0 | 2/0/8 | box 4; Save | FormActions | CardTitle ×5, h3 ×2 | – | 0 |
| `billing: contract-lines/UsageContractLinePresetConfiguration` | 0/2/0 | 1/0/4 | box 2; Save | FormActions | CardTitle ×2, h3 | – | 0 |
| `billing: contract-lines/UsageContractLinePresetServicesList` | 1/0/2 | 0/0/0 | box 1, toast; Save | own | h4 ×2 | CurrencyInput | label 2 |
| `billing: contracts/BucketOverlayFields` | 0/3/0 | 0/0/0 | – | – | – | NumericInput, CurrencyInput | 0 |
| `billing: contracts/BucketPoolEditor` | 5/14/0 | 0/0/0 | field 1, box 1, toast; Save + Save off | – | – | NumericInput ×6, CurrencyInput ×2 | err 1 |
| `billing: contracts/ContractDetail` | 0/16/0 | 1/0/4 | red border, box 3; Save + Save off | own | CardTitle ×6 | DatePicker ×2, NumericInput ×2, CurrencyInput | 0 |
| `billing: contracts/ContractLineFrequencyResolution` | 0/2/0 | 0/0/0 | – | – | – | – | 0 |
| `billing: contracts/ContractLines` | 2/12/0 | 0/0/0 | box 1, toast; Save + Save off | own | h3, h4 | **browser date** ×3, NumericInput ×3, CurrencyInput | date 3 |
| `billing: contracts/ContractTemplateDetail` | 0/7/0 | 0/0/4 | box 3; Save | FormActions | h2, CardTitle ×11, h3 | – | 0 |
| `billing: contracts/PrepaidBlockLinesEditor` | 0/3/0 | 0/0/0 | – | – | h4 | CurrencyInput | 0 |
| `billing: contracts/RecurringUnitSchedulePanel` | 0/5/1 | 0/0/0 | box 7; Save + Save off | own | h5 | DatePicker ×2, NumericInput, CurrencyInput | label 1 |
| `billing: contracts/TemplateDefaultDiscountsPanel` | 5/0/0 | 0/0/0 | box 1; Save | own | CardTitle | **browser date** ×2, NumericInput, CurrencyInput | date 2 |
| `billing: contracts/wizard-steps/BucketPoolDraftEditor` | 6/15/0 | 0/0/0 | – | – | – | NumericInput ×6, CurrencyInput ×2 | 0 |
| `billing: contracts/wizard-steps/ContractBasicsStep` | 1/21/0 | 0/6/0 | box 2; parent | – | h3, h4 ×3 | DatePicker ×2, NumericInput ×4, CurrencyInput | err 2, star 6, head 1 |
| `billing: contracts/wizard-steps/ContractDiscountsPanel` | 5/0/1 | 0/0/0 | box 1; Save | – | h3 | **browser date** ×2, NumericInput, CurrencyInput | label 1, date 2 |
| `billing: contracts/wizard-steps/FixedLineEditor` | 1/8/0 | 0/1/0 | – | – | – | CurrencyInput, NumericInput | star 1, head 1 |
| `billing: contracts/wizard-steps/HourlyServicesStep` | 0/6/0 | 0/0/0 | – | – | h3 | NumericInput ×2, CurrencyInput | head 1 |
| `billing: contracts/wizard-steps/ProductsStep` | 0/5/0 | 0/0/0 | box 1; Save | – | h3 | NumericInput, CurrencyInput | 0 |
| `billing: contracts/wizard-steps/TemplateLinesStep` | 0/7/0 | 0/0/0 | box 4; server | – | h3 ×2 | CurrencyInput, NumericInput ×3 | 0 |
| `billing: contracts/wizard-steps/UsageBasedServicesStep` | 0/5/0 | 0/0/0 | – | – | h3 | CurrencyInput | head 1 |
| `billing: documents/DocumentTemplateEditor` | 2/0/2 | 0/0/0 | box 2, toast; Save | own | h2, legend | NumericInput | label 2 |
| `billing: invoice-designer/DesignerShell` | 0/0/16 | 0/0/0 | red border, box 1; server + Save off | – | h3 | NumericInput ×5 | label 16, err 1 |
| `billing: invoice-designer/DesignerVisualWorkspace` | 1/0/1 | 0/0/0 | red border, box 4; server + Save off | – | – | – | label 1, err 2 |
| `billing: invoice-designer/inspector/DesignerSchemaInspector` | 1/0/11 | 0/0/0 | – | own | – | NumericInput ×3 | label 11 |
| `billing: invoice-designer/inspector/widgets/BundleComponentRowsWidget` | 2/0/0 | 0/0/0 | – | – | legend ×2 | – | 0 |
| `billing: invoice-designer/inspector/widgets/TableEditorWidget` | 0/0/11 | 0/0/0 | – | – | – | – | label 11 |
| `billing: invoice-designer/inspector/widgets/TotalsRowsEditorWidget` | 0/0/4 | 0/0/0 | – | own | – | – | label 4 |
| `billing: invoice-designer/toolbar/DesignerToolbar` | 0/0/3 | 0/0/0 | – | – | – | NumericInput | label 3 |
| `billing: invoice-designer/transforms/TransformsWorkspace` | 1/0/13 | 0/0/0 | red border, box 2; typing | – | – | – | label 13, err 1 |
| `billing: InvoiceTemplateEditor` | 0/0/2 | 0/0/0 | box 1; Save | own | h2 | – | label 2 |
| `billing: invoicing/DraftInvoiceDetailsCard` | 2/2/0 | 1/0/0 | field 1, box 1; Save | own | CardTitle | DatePicker ×2 | 0 |
| `billing: invoicing/InvoiceTermPicker` | 1/1/0 | 0/0/0 | – | – | – | DatePicker | 0 |
| `billing: LineItem` | 0/0/13 | 0/0/0 | field 2; server + Save off | – | h3 | NumericInput ×3, CurrencyInput ×3 | label 13, err 2 |
| `billing: ManualInvoices` | 6/0/6 | 2/0/0 | box 4; Save + Save off | own | h3 ×2, h2, h4 | DatePicker, **browser date**, NumericInput | head 1, label 6, date 1 |
| `billing: PrepaymentInvoices` | 0/0/3 | 0/0/0 | box 1; Save + Save off | own | h2 | CurrencyInput | label 3 |
| `billing: project-billing/CapPanel` | 0/2/0 | 0/0/0 | toast; Save | FormActions | h3 | CurrencyInput | 0 |
| `billing: project-billing/PhaseRateOverridesEditor` | 0/4/0 | 0/0/0 | toast; server | FormActions | h3 | CurrencyInput | 0 |
| `billing: PropertyEditor` | 0/0/6 | 0/0/0 | – | – | – | NumericInput | label 6 |
| `billing: quotes/QuoteApprovalDashboard` | 1/0/1 | 0/0/0 | box 1; Save | – | – | NumericInput | label 1 |
| `billing: quotes/QuoteDocumentTemplateEditor` | 1/0/3 | 0/0/0 | red border, box 5; Save + Save off | own | h2 | NumericInput | label 3, err 2 |
| `billing: quotes/QuoteLineItemsEditor` | 4/0/0 | 1/0/0 | – | – | h3 | CurrencyInput ×2, NumericInput ×2 | 0 |
| `billing: RecurringServicePeriodsTab` | 0/0/3 | 0/0/0 | red border, box 1; server | – | h3 ×2 | – | label 3, err 1 |
| `billing: reports/ProfitabilityReport` | 0/2/0 | 0/0/0 | box 1; Save | own | h3, h4 ×3, h5, h2 | DatePicker ×2 | 0 |
| `billing: reports/SpendByBillingProfileReport` | 1/2/0 | 0/0/0 | box 2; server + Save off | – | h3 ×2, h4 | DatePicker ×2 | 0 |
| `billing: service-config/ServiceTaxSettings` | 1/0/0 | 0/0/0 | box 2; Save | own | CardTitle | – | err 2 |
| `billing: service-configurations/BaseServiceConfigPanel` | 0/3/0 | 0/0/0 | field 2, box 1; typing | – | h3 | NumericInput, CurrencyInput | err 2 |
| `billing: service-configurations/BucketServiceConfigPanel` | 0/4/0 | 0/0/0 | field 2; typing | – | h3 | NumericInput, CurrencyInput | err 2 |
| `billing: service-configurations/HourlyServiceConfigPanel` | 0/4/0 | 0/0/0 | field 3; Save + Save off | – | h3, h4 | NumericInput ×2, CurrencyInput | err 3 |
| `billing: service-configurations/UsageServiceConfigPanel` | 0/7/0 | 0/0/0 | field 2, box 1; Save + Save off | – | h3, h4 | NumericInput ×3, CurrencyInput | err 2 |
| `billing: tax/TaxSettingsForm` | 0/0/2 | 0/0/0 | box 1; Save | own | h2, CardTitle ×2 | – | label 2 |
| `client-portal: account/ProfileSection` | 0/0/5 | 0/2/0 | field 4, box 1; typing + Save | FormActions | – | – | label 5, star 2, err 5 |
| `client-portal: auth/ClientPortalTenantDiscovery` | 0/1/0 | 1/0/0 | toast; Save + Save off | own | CardTitle ×2 | – | 0 |
| `client-portal: billing/HoursByServiceTab` | 0/0/2 | 0/0/0 | – | – | CardTitle, h3 | DatePicker ×2 | label 2 |
| `client-portal: billing/UsageMetricsTab` | 0/0/2 | 0/0/0 | – | – | CardTitle, h3 ×3 | DatePicker ×2 | label 2 |
| `client-portal: tickets/TicketDetails` | 0/0/6 | 0/0/0 | red border, box 2, toast; Save | own | – | – | err 2, label 6 |
| `clients: clients/BillingConfigForm` | 7/0/1 | 0/0/0 | box 1; server | – | – | – | label 1, err 1 |
| `clients: clients/BillingProfileContacts` | 0/0/0 | 0/0/0 | toast; server + Save off | FormActions | h4 | – | 0 |
| `clients: clients/ClientBillingProfileSettings` | 1/5/0 | 0/0/0 | toast; server | FormActions | – | – | 0 |
| `clients: clients/ClientCreditDrawdownSettings` | 3/2/0 | 0/0/0 | toast; server | – | – | – | 0 |
| `clients: clients/ClientCreditExpirationSettings` | 0/4/0 | 0/0/0 | toast; server | – | – | NumericInput | 0 |
| `clients: clients/ClientDetails` | 0/0/4 | 0/0/0 | field 1, box 1, toast; leaving + Save | FormActions | h2 | – | label 4, err 2 |
| `clients: clients/ClientDetailsTabContent` | 1/0/13 | 0/0/0 | red border, box 2; leaving + Save off | FormActions | – | DatePicker | label 13, err 2 |
| `clients: clients/ClientExternalCreditSettings` | 0/2/0 | 0/0/0 | toast; server | – | – | – | 0 |
| `clients: clients/ClientPrepaidBalanceAlertSettings` | 4/8/0 | 0/0/0 | field 2, box 1, toast; Save + Save off | FormActions | – | CurrencyInput ×2, NumericInput ×5 | err 3 |
| `clients: clients/ClientZeroDollarInvoiceSettings` | 1/2/0 | 0/0/0 | toast; server | – | – | – | 0 |
| `clients: clients/contact-groups/ClientDefaultContactGroupField` | 0/0/1 | 0/0/0 | box 1, toast; Save + Save off | – | – | – | label 1, err 1 |
| `clients: clients/InvoiceCopyRecipientsField` | 4/0/0 | 0/0/0 | box 1; server | – | – | – | err 1 |
| `clients: clients/TaxRateCreateForm` | 0/5/0 | 2/0/11 | red border, box 2; typing + Save | own | – | DatePicker ×2, NumericInput | err 1 |
| `clients: clients/TaxSettingsForm` | 0/0/2 | 0/0/0 | box 2; Save | FormActions | CardTitle ×2 | – | label 2 |
| `clients: contacts/ContactDetailsEdit` | 0/0/0 | 0/0/0 | box 1; Save + Save off | FormActions | h2 | – | 0 |
| `clients: contacts/PortalBillingProfileAccess` | 0/1/1 | 0/0/0 | toast; server | – | – | – | label 1 |
| `documents: AssociatedEntityPicker` | 2/0/1 | 0/0/0 | – | – | – | – | label 1 |
| `documents: DocumentFilters` | 0/0/7 | 0/0/0 | – | – | – | DatePicker ×2 | label 7 |
| `documents: DocumentForm` | 0/0/8 | 0/0/10 | field 5, box 1; Save | own | – | NumericInput | label 8, err 5 |
| `documents: Documents` | 0/0/0 | 0/0/0 | box 4, toast; Save | FormActions | h2 | rich text | 0 |
| `documents: kb/KBArticleEditor` | 0/0/7 | 0/0/0 | toast; Save | own | CardTitle ×3 | – | label 7 |
| `documents: kb/KBArticleFilters` | 0/0/7 | 0/0/0 | – | – | CardTitle | – | label 7 |
| `ee workflows: automation-hub/WorkflowActionInputFixedPicker` | 3/0/0 | 0/0/0 | – | – | – | – | 0 |
| `ee: billing/simulator/AssumptionsPanel` | 0/0/4 | 0/0/0 | red border, box 1; server + Save off | – | h3 | DatePicker ×2, NumericInput ×2 | err 1, label 4 |
| `ee: billing/simulator/ScenarioPanel` | 0/0/20 | 0/0/0 | – | – | h3 | DatePicker ×2, CurrencyInput ×6, NumericInput ×12 | label 20 |
| `ee: chat/Chat` | 1/0/0 | 0/0/0 | – | – | h1, h3 ×5, h4 | – | foot 1 |
| `ee: flow/nodes/DecisionNode` | 0/0/2 | 0/0/0 | – | – | – | – | label 2 |
| `ee: GmailProviderForm` | 1/0/0 | 0/0/0 | box 3; Save | own | CardTitle ×2 | – | head 1 |
| `ee: ImapProviderForm` | 1/18/0 | 0/0/0 | field 12, box 2; Save | own | CardTitle ×3 | NumericInput | 0 |
| `ee: marketplace/ContractItemMarketplacePanel` | 0/17/0 | 0/0/0 | box 2, toast; Save | own | h4 | **browser date** ×4, NumericInput, CurrencyInput | date 4 |
| `ee: workflow-designer/DateTriggerStatusAgeFields` | 2/0/4 | 0/0/0 | – | – | – | NumericInput ×2 | label 4 |
| `ee: workflow-designer/WorkflowActionInputFixedPicker` | 4/0/0 | 0/0/0 | field 1; server | – | – | – | 0 |
| `ee: workflow-designer/WorkflowAiSchemaSection` | 3/0/4 | 0/0/0 | field 1; typing | – | – | – | label 4, err 1 |
| `ee: workflow-designer/WorkflowComposeTextSection` | 2/0/0 | 0/0/0 | red border, box 2; server | – | – | – | err 2 |
| `ee: workflow-designer/WorkflowDesigner` | 34/8/8 | 1/1/0 | field 1, box 14, toast; Save + Save off | own | h3 ×2, h2 | **browser date**, DateTimePicker, NumericInput ×14 | err 14, label 8, date 1, foot 1, star 1 |
| `ee: workflow-designer/WorkflowRecipientEditors` | 1/1/0 | 0/0/0 | box 1; parent | – | – | – | err 1 |
| `integrations: accounting-mappings/AccountingMappingBulkGrid` | 2/0/0 | 0/0/0 | box 1; Save | own | – | – | err 1 |
| `integrations: csv/CSVExportLockResetPanel` | 2/0/0 | 0/0/0 | box 1; server | – | CardTitle | – | foot 1 |
| `integrations: email/forms/InboundEmailRuleForm` | 8/15/4 | 9/0/0 | box 2; Save + Save off | own | – | – | label 4 |
| `integrations: email/forms/InboundTicketDefaultsForm` | 2/10/0 | 2/0/12 | box 1; Save + Save off | own | – | – | 0 |
| `integrations: email/GmailProviderForm` | 1/0/0 | 0/0/0 | box 4; Save | own | CardTitle ×2 | – | head 1 |
| `integrations: email/ImapProviderForm` | 1/18/0 | 0/0/0 | field 12, box 2; Save | own | CardTitle ×3 | NumericInput | 0 |
| `integrations: email/MicrosoftProviderForm` | 1/6/0 | 0/0/4 | field 2, box 3; Save + Save off | own | CardTitle ×4 | NumericInput | err 2 |
| `integrations: email/providers/gmail/BasicConfigCard` | 0/4/0 | 0/0/4 | field 2; typing | – | CardTitle | – | err 2 |
| `integrations: email/TrustedGatewaySettings` | 1/1/0 | 0/0/0 | toast; server | FormActions | – | – | 0 |
| `inventory: GhostUsageReport` | 1/2/2 | 0/0/0 | field 1, toast; server + Save off | – | h2 | DatePicker ×2 | label 2, err 1 |
| `inventory: MarginReport` | 0/2/0 | 0/0/0 | toast; server + Save off | – | – | DatePicker ×2 | 0 |
| `inventory: WriteOffsReport` | 0/2/0 | 0/0/0 | toast; server + Save off | – | h2 ×2 | DatePicker ×2 | 0 |
| `onboarding: steps/AddClientStep` | 0/4/0 | 0/0/0 | field 3; leaving | – | h2 | – | err 3 |
| `onboarding: steps/BillingSetupStep` | 0/10/0 | 0/0/8 | box 1, toast; server + Save off | – | h2, h3, h4 ×2 | NumericInput | 0 |
| `onboarding: steps/ClientContactStep` | 0/3/0 | 0/0/0 | field 1; typing | – | h2 ×2 | – | err 1 |
| `onboarding: steps/ClientInfoStep` | 2/13/0 | 7/7/0 | red border, box 1; leaving | – | h3 ×2, h2 ×2 | – | star 7, err 1 |
| `onboarding: steps/TeamMembersStep` | 0/6/0 | 0/0/0 | red border, box 3; Save + Save off | – | h2, h3 | – | 0 |
| `onboarding: steps/TicketingConfigStep` | 0/24/0 | 0/0/12 | toast; server + Save off | own | h2 ×2, h4 ×9 | NumericInput ×6 | foot 1, head 7 |
| `projects: PhaseListItem` | 0/0/5 | 0/0/0 | – | own | – | DatePicker ×2 | label 5, foot 1 |
| `projects: project-templates/CreateTemplateForm` | 0/0/4 | 0/0/4 | toast; server | own | – | – | label 4 |
| `projects: project-templates/TemplateEditor` | 0/0/4 | 0/0/0 | toast; server + Save off | own | h2 ×2 | NumericInput ×2 | foot 1, label 4 |
| `projects: project-templates/wizard-steps/TemplateBasicsStep` | 0/3/0 | 1/0/2 | – | – | – | – | 0 |
| `projects: project-templates/wizard-steps/TemplatePhasesStep` | 0/4/0 | 0/0/2 | – | – | h3, h4 | NumericInput ×2 | 0 |
| `projects: project-templates/wizard-steps/TemplateStatusColumnsStep` | 0/2/0 | 0/0/0 | – | own | h3 | – | 0 |
| `projects: project-templates/wizard-steps/TemplateTasksStep` | 1/12/0 | 0/0/2 | – | – | h3 ×2, h4 | rich text, NumericInput ×3 | 0 |
| `projects: ProjectDetailsEdit` | 0/0/11 | 1/0/6 | red border, box 1, toast; Save | FormActions | – | DatePicker ×2, NumericInput | label 11, foot 2 |
| `scheduling: time-management/time-entry/time-sheet/TimeEntryEditForm` | 0/0/7 | 0/2/0 | field 2, box 3; typing + Save | FormActions | – | DatePicker, TimePicker ×2 | label 7, star 2, err 5 |
| `scheduling: time-management/time-entry/time-sheet/TimeSheetHeader` | 0/1/0 | 0/0/0 | – | own | h2 | – | 0 |
| `server: app/accept/[token]/AcceptanceForm` | 2/0/0 | 0/0/0 | field 1, box 1; Save | – | h1 ×2, h2 ×2 | – | err 2 |
| `server: app/auth/password-reset/set-new-password/SetNewPasswordClient` | 0/3/0 | 2/0/0 | – | own | h2 | – | head 1 |
| `server: app/auth/portal/setup/page` | 0/3/0 | 2/0/0 | toast; Save | own | CardTitle ×2 | – | 0 |
| `server: app/auth/register/page` | 0/0/0 | 4/1/0 | – | own | h2 | – | star 1 |
| `server: app/auth/team/setup/page` | 0/3/0 | 2/0/0 | toast; Save | own | CardTitle ×2 | – | 0 |
| `server: app/msp/extensions/[id]/debug/page` | 4/0/4 | 0/0/0 | red border, box 1; server + Save off | – | h1 | – | label 4 |
| `server: app/msp/service-requests/AnswerMappingSection` | 8/0/0 | 0/0/0 | toast; server + Save off | – | h2 | – | 0 |
| `server: app/msp/service-requests/ServiceRequestAudienceEditor` | 1/0/0 | 0/0/0 | – | own | – | – | 0 |
| `server: app/msp/service-requests/ServiceRequestDefinitionEditorPage` | 12/0/0 | 0/0/0 | field 2, box 2, toast; Save + Save off | own | h2 ×7, h3 ×3 | NumericInput | err 1 |
| `server: app/msp/share_document/page` | 0/0/0 | 0/0/0 | – | own | – | rich text | 0 |
| `server: co-managed/CoManagedClientSetup` | 2/4/0 | 5/0/0 | box 1; Save + Save off | own | CardTitle | NumericInput | 0 |
| `server: co-managed/CoManagedCommentAttachments` | 1/0/0 | 0/0/0 | field 1; Save | – | h4 | – | err 1 |
| `server: co-managed/CoManagedPolicyEditors` | 2/0/0 | 0/0/0 | field 1, box 2; Save + Save off | FormActions | h3, CardTitle ×2 | – | err 1 |
| `server: co-managed/CoManagedPolicyPanel` | 2/0/0 | 0/0/0 | box 3; server + Save off | – | CardTitle ×3 | – | 0 |
| `server: co-managed/CoManagedProjectTaskConversation` | 2/0/0 | 0/0/0 | box 2; Save + Save off | own | h2 | – | 0 |
| `server: co-managed/CoManagedProjectTaskEditor` | 2/0/0 | 0/0/0 | box 2; Save + Save off | FormActions | – | DatePicker | 0 |
| `server: co-managed/CoManagedRequesterTaskConversation` | 0/0/0 | 0/0/0 | – | own | – | – | 0 |
| `server: co-managed/CoManagedSeatAccess` | 2/0/0 | 0/0/0 | box 1; server | – | h4 ×3 | – | 0 |
| `server: co-managed/CoManagedSeatBoardPicker` | 2/0/0 | 0/0/0 | – | – | – | – | 0 |
| `server: co-managed/CoManagedSeatPanel` | 0/1/0 | 0/0/0 | box 1; server | own | CardTitle ×3 | NumericInput | 0 |
| `server: co-managed/CoManagedSeatSetup` | 0/3/0 | 1/0/0 | box 2; Save + Save off | own | – | NumericInput | 0 |
| `server: co-managed/CoManagedSlaPolicyPanel` | 2/0/0 | 0/0/0 | box 1; server + Save off | FormActions | CardTitle | – | 0 |
| `server: co-managed/CoManagedTicketHandbackComposer` | 1/0/0 | 1/0/0 | box 1; server + Save off | own | – | – | err 1 |
| `server: co-managed/CoManagedUpgradePurchase` | 1/1/0 | 0/0/0 | – | – | – | NumericInput | 0 |
| `server: forms/builder/FormBuilderInspector` | 16/0/3 | 0/0/0 | – | – | h3 | **browser date**, NumericInput | label 3, date 1 |
| `server: forms/builder/FormBuilderVisibilityRules` | 6/0/0 | 0/0/0 | – | – | – | NumericInput | 0 |
| `server: opportunities/OpportunityForecastView` | 2/0/0 | 0/0/0 | toast; server | – | h3 | – | 0 |
| `server: telephony/QuickCallTicketForm` | 5/0/3 | 1/0/0 | – | FormActions | h1 | NumericInput | label 3 |
| `sla: SlaPolicyForm` | 15/7/0 | 1/0/0 | field 6, box 2; Save | own | CardTitle ×3 | NumericInput ×6 | err 3 |
| `surveys: analytics/FilterPanel` | 3/0/0 | 0/0/0 | – | – | – | – | 0 |
| `surveys: public/SurveyResponsePage` | 0/0/1 | 0/0/0 | box 1; Save + Save off | own | CardTitle ×2 | – | label 1 |
| `telephony: IncomingCallCard` | 0/0/2 | 0/0/0 | – | own | – | – | label 2 |
| `tickets: cannedResponses/CannedResponseEditor` | 0/6/0 | 0/0/0 | box 2; Save | FormActions | – | rich text | 0 |
| `tickets: recurring/RecurringTicketEditor` | 1/12/0 | 0/0/0 | box 4; Save + Save off | FormActions | – | DatePicker, TimePicker ×2, NumericInput | 0 |
| `tickets: templates/TicketTemplateEditor` | 1/6/0 | 0/0/0 | box 4; Save | FormActions | – | rich text | foot 1, err 1 |
| `tickets: ticket/bento/BentoTimelineTile` | 0/3/0 | 0/0/0 | toast; Save + Save off | own | – | rich text, DateTimePicker | 0 |
| `tickets: ticket/TicketConversation` | 0/4/0 | 0/0/0 | toast; Save | own | h3 ×2, h2 | rich text, DateTimePicker | 0 |
| `tickets: ticket/TicketFixedFeeServicesCard` | 0/5/0 | 0/0/0 | toast; Save + Save off | own | – | NumericInput | 0 |
| `tickets: ticket/TicketMaterialsCard` | 0/7/0 | 0/0/0 | toast; Save + Save off | own | – | NumericInput | 0 |
| `tickets: ticket/TicketStopwatchControls` | 0/3/0 | 0/0/0 | – | own | – | – | 0 |
| `user-activities: ActivityDetailViewerDrawer` | 0/0/0 | 0/0/0 | box 2, toast; Save | FormActions | h2 ×6 | rich text | 0 |
| `user-activities: AdHocDetailPanel` | 0/4/0 | 0/0/0 | box 2, toast; Save | FormActions | h2 | DateTimePicker ×2 | err 2 |

### Forms that change while they are filled in

In these forms a field comes or goes with the value of another one, which stands in bold. A name
in code type is the id of a control without a label, or a component that draws several fields.
Steps of a wizard and the switch between reading and editing are not in the list.

| Form | What comes and goes | Card |
|---|---|---|
| `assets: AssetDashboardClient` | **`bulk-location-mode`**: Location, Enter a custom location or area. **`bulk-group-select`**: Name, Kind | 3 |
| `assets: AssetForm` | **Virtual machine**: Hypervisor. **Primary location**: Enter a custom location or area. **Assign next automatic tag**: Asset tag. **Ownership**: Requestable. **Client**: Billing profile | 4 |
| `assets: checkouts/CheckOutDialog` | **`HolderPicker`**: Email the holder, Requires acceptance | 3 |
| `assets: checkouts/HolderPicker` | **Internal**: Client, Contact, User, Location, Asset | 3 |
| `assets: groups/AssetGroupDrawer` | **Kind**: Owner, Users | 3 |
| `assets: QuickAddAsset` | **Ownership**: Client, Enter a custom location or area. **Assign automatically**: Enter asset tag. **Type**: `CustomTypeFieldsPanel` | 3 |
| `assets: settings/AssetTypeSchemaEditor` | **Kind**: Options (comma-separated) | 3 |
| `assets: tabs/CreateMaintenanceScheduleDialog` | **Frequency**: Unit, On day of the month (optional). **Unit**: On day of the month (optional) | 3 |
| `billing: accounting/AccountingExportsTab` | **Adapter**: Target company (realm) | 3 |
| `billing: contract-lines/FixedContractLineConfiguration` | **Adjust for partial periods**: Billing cycle alignment | 4 |
| `billing: contract-lines/FixedContractLinePresetConfiguration` | **Adjust for partial periods**: Billing cycle alignment | 4 |
| `billing: contract-lines/GenericContractLineServicesList` | **`add-generic-service`**: How does this service price?, `add-generic-service-rate` | 4 |
| `billing: contract-lines/HourlyContractLinePresetServicesList` | **Recommend bucket of hours**: Bucket fields | 4 |
| `billing: contract-lines/ServiceUsageConfigForm` | **Enable tiered pricing for**: `ServiceTierEditor` | 4 |
| `billing: contract-lines/UsageContractLinePresetServicesList` | **Recommend bucket of consumption**: Bucket fields | 4 |
| `billing: ContractLineDialog` | **Service**: Minimum billable time (minutes), Round up to nearest (minutes). **Recommend bucket of hours**: Bucket fields. **Item**: Recurring base rate (optional), Adjust for partial periods | 3 |
| `billing: contracts/BucketPoolEditor` | **After-hours burn multiplier**: Multiplier (e.g. 1.5), Business hours schedule. **Covers all services on this line**: Member services, Amount | 4 |
| `billing: contracts/ContractDetail` | **Use tenant renewal defaults**: Renewal mode, Notice period (days), Renewal term (months), Renewal ticket board, Renewal ticket status. **PO required**: PO amount | 4 |
| `billing: contracts/ContractDialog` | **Use tenant renewal defaults**: Renewal mode, Notice period (days), Renewal term (months). **Require purchase order**: PO number, PO amount (optional) | 3 |
| `billing: contracts/ContractDiscounts` | **Type**: Percent (0–100). **Scope**: Service, Contract line | 3 |
| `billing: contracts/ContractLines` | **Hourly rate**: Recurring seats/units, `UsageServiceConfigPanel`, Enable bucket usage tracking, Bucket fields, `RecurringUnitSchedulePanel`. **Enable bucket usage tracking**: Bucket fields | 4 |
| `billing: contracts/CreateCustomContractLineDialog` | **Service**: Minimum billable time (minutes), Round up to nearest (minutes). **Add bucket of hours**: Bucket fields. **Cadence owner**: Billing frequency. **Item**: Recurring base rate, Adjust for partial periods | 3 |
| `billing: contracts/PrepaidBlockConfigFields` | **Issue blocks**: Unused hours, Expires after (months), Issue next block at usage (%), The block runs out, The block expires, The contract renews, Follow-on invoice | 3 |
| `billing: contracts/PricingScheduleDialog` | **Use duration**: Duration, Unit, Has end date, End date. **Has end date**: End date. **Use default rate**: Fee per billing period | 3 |
| `billing: contracts/RecurringUnitSchedulePanel` | **Apply a one-time mid-period true-up**: Quantity changes on | 4 |
| `billing: contracts/template-wizard/steps/TemplateHourlyServicesStep` | **Set bucket of hours**: Bucket fields | 3 |
| `billing: contracts/template-wizard/steps/TemplateUsageBasedServicesStep` | **Set bucket allocation**: Bucket fields | 3 |
| `billing: contracts/TemplateDefaultDiscountsPanel` | **`template-default-discount-kind`**: Value. **`template-default-discount-scope`**: Template line, Service | 4 |
| `billing: contracts/wizard-steps/BucketPoolDraftEditor` | **After-hours burn multiplier**: Multiplier (e.g. 1.5), Business hours schedule. **Covers all services on this line**: Member services, Burn multiplier | 4 |
| `billing: contracts/wizard-steps/ContractBasicsStep` | **Recurring cadence default**: Billing frequency. **Renewal mode**: Notice period (days), Renewal term (months). **Require purchase order for invoicing**: PO number, PO amount | 4 |
| `billing: contracts/wizard-steps/ContractDiscountsPanel` | **Type**: Percent (0–100), Amount | 4 |
| `billing: contracts/wizard-steps/TemplateLinesStep` | **Minimum billable time (minutes)**: `tpl-line-frequency-resolution`, Billing frequency | 4 |
| `billing: FixedContractLineServicesList` | **`add-service`**: `fixed-add-product-rate` | 4 |
| `billing: invoice-designer/DesignerShell` | **Paper preset**: `CustomPageSizeFields` | 4 |
| `billing: invoice-designer/transforms/TransformsWorkspace` | **Operation**: Field | 4 |
| `billing: invoicing/SendInvoiceEmailDialog` | **Delivery method**: From | 3 |
| `billing: LineItem` | **Discount type**: Percentage | 4 |
| `billing: ManualInvoices` | **Source sales order**: Client, Billing profile, `InvoiceTermPicker`, Invoice number (optional), This is a prepayment invoice (creates credit), Credit expiration date, Billed service, Units, Effective date, Description (optional), Reason (optional). **This is a prepayment invoice (creates credit)**: Credit expiration date. **Client**: Billing profile, `InvoiceTermPicker` | 4 |
| `billing: payments/AlgaPayRefundDialog` | **Settled payment**: Refund amount (…) | 3 |
| `billing: project-billing/BillingSetupWizard` | **Billing model**: Total price, Deposit treatment, Budget cap (optional), Notify at (%). **Budget cap (optional)**: Notify at (%) | 3 |
| `billing: project-billing/ScheduleEntryDialog` | **Value as**: Amount (…), Increase project total by this amount, Percentage. **Amount (…)**: Increase project total by this amount. **Trigger**: Phase, Trigger date | 3 |
| `billing: quotes/QuoteApprovalDashboard` | **Let clients review and approve quotes from the email link without signing in**: Link lifetime (hours) | 4 |
| `billing: quotes/QuoteLineItemsEditor` | **Optional**: Pre-selected. **Recurring**: `quote-line-frequency`. **`quote-discount-type`**: Amount. **`quote-discount-target-type`**: Item, Service | 4 |
| `billing: service-configurations/FixedServiceConfigPanel` | **How does this service price?**: Unit rate. **Adjust for partial periods**: Billing cycle alignment | 3 |
| `billing: service-configurations/ServiceConfigurationPanel` | **Recommend bucket of hours**: Bucket fields | 3 |
| `billing: service-configurations/UsageServiceConfigPanel` | **Enable tiered pricing**: From (…), To (…), Rate per | 4 |
| `billing: settings/billing/CreditDrawdownSettings` | **Eligible service types**: `credit-eligible-service-type` | 4 |
| `billing: settings/billing/CreditExpirationSettings` | **Enable credit expiration**: Expiration period (days), Notification days | 4 |
| `billing: settings/billing/PaymentTermEditor` | **Due date rule**: Day of month (1–31) | 4 |
| `billing: settings/billing/QuickAddProduct` | **Track inventory**: Serialized, Kit, Asset role, Requestable through service requests, Creates asset on delivery, Default asset type, Default asset ownership, Default specs for delivered assets, Reorder point, Reorder quantity, Kit pricing mode. **Asset role**: Requestable through service requests. **Creates asset on delivery**: Default asset type, Default asset ownership, Default specs for delivered assets. **Kit**: Kit pricing mode | 3 |
| `billing: settings/billing/QuickAddService` | **Billing method**: Unit of measure. **Service type**: SKU, Inventory count, Seat limit, License term | 3 |
| `billing: settings/billing/RenewalAutomationSettings` | **Due date action**: Renewal ticket board, Renewal ticket status | 4 |
| `billing: settings/billing/ServiceCatalogManager` | **Service type**: SKU, Inventory count, Seat limit, License term | 3 |
| `billing: settings/billing/ServiceCategoriesSettings` | **Skip this item**: New name | 3 |
| `billing: settings/billing/ServiceTypeSettings` | **Skip this item**: Import with different name, Import with different order | 3 |
| `billing: tax/TaxSettingsForm` | **(unnamed switch)**: Tax exemption certificate number | 4 |
| `billing: TaxCapFields` | **Rate currency**: Tax cap (…) | 3 |
| `client-portal: settings/VisibilityGroupsSettings` | **Limit what members see in the client portal**: Hidden from client portal, Ticket visibility, Device visibility, Project visibility | 4 |
| `clients: clients/ClientBillingSchedule` | **Billing cycle**: Day, Weekday, First cycle start date (UTC), Month | 3 |
| `clients: clients/ClientContractDialog` | **Ongoing (no end date)**: End date, Use tenant renewal defaults, Renewal mode, Notice period (days), Renewal term (months). **Use tenant renewal defaults**: Renewal mode, Notice period (days), Renewal term (months) | 3 |
| `clients: clients/ClientCreditDrawdownSettings` | **Eligible service types**: `client-credit-eligible-service-type` | 4 |
| `clients: clients/ClientCreditExpirationSettings` | **`enable-credit-expiration`**: Expiration period (days), Notification days | 4 |
| `clients: clients/ClientExternalCreditSettings` | **`client-has-external-credit`**: Note shown to the customer | 4 |
| `clients: clients/ClientPrepaidBalanceAlertSettings` | **`enable-prepaid-credit-alert`**: Credit threshold, Currency, Credit top-up amount. **`enable-prepaid-bucket-alert`**: Consumption threshold (%), Bucket top-up minutes, Contract, When an alert fires, Skip top-ups within this many days of contract end. **`prepaid-alert-notify-client`**: When an alert fires, Credit top-up amount, Bucket top-up minutes, Skip top-ups within this many days of contract end. **When an alert fires**: Credit top-up amount, Bucket top-up minutes, Skip top-ups within this many days of contract end | 4 |
| `clients: clients/contact-groups/ContactGroupFormDialog` | **Limit what members see in the client portal**: Boards, `client-contact-groups-scope` | 3 |
| `clients: clients/MergeClientsDialog` | **Client to merge**: No profile, Location, `merge-contact-manager`, `merge-contact-tickets`, `merge-contract-choice`, Cutover date. **`merge-contract-choice`**: Cutover date | 3 |
| `clients: clients/TaxSettingsForm` | **(unnamed switch)**: Exemption certificate | 4 |
| `clients: contacts/ContactEmailAddressesEditor` | **Email label**: Custom email label | 3 |
| `clients: contacts/ContactLocationsEditor` | **Option**: Primary | 3 |
| `clients: contacts/ContactPhoneNumbersEditor` | **Phone type**: Custom phone type | 3 |
| `clients: contacts/PortalBillingProfileAccess` | **Billing segments**: `portal-segment` | 4 |
| `clients: interactions/QuickAddInteraction` | **Create Teams meeting**: Attendees. **Start time**: Add to schedule, Schedule for. **Add to schedule**: Schedule for | 3 |
| `documents: kb/KBArticleEditor` | **Audience**: Visible to, Clients. **Visible to**: Clients | 4 |
| `documents: ShareLinkDialog` | **Share type**: Password. **Set expiration date**: Expiration date. **Limit downloads**: Max downloads | 3 |
| `ee workflows: automation-hub/WorkflowScheduleDialog` | **Trigger type**: Run at, Run on, Calendar source, Business-hours schedule, Frequency, Time, Day of month, Cron, Timezone. **Run on**: Calendar source, Business-hours schedule. **Calendar source**: Business-hours schedule. **Frequency**: Day of month | 3 |
| `ee workflows: automation-hub/WorkflowScheduleTimezonePicker` | **(unnamed list)**: `TimezonePicker`, Custom timezone | 3 |
| `ee: billing/MarketplaceBillingIssueQueueTab` | **Mapping target type**: Target client | 3 |
| `ee: billing/simulator/ScenarioPanel` | **Billing schedule**: Billing frequency. **Line type**: Billing timing, Overtime, Recurring line price, Line minimum billable minutes, Line round up to minutes. **Overtime**: Overtime threshold (hours), Overtime rate per hour. **Service billing method**: Minimum billable minutes, Round up to minutes, Usage unit, Minimum usage, Tiered pricing, Tier minimum, Tier maximum, Tier rate, Included units, Rollover. **Discount type**: Discount value | 4 |
| `ee: credentials/CredentialRestrictDialog` | **Restrict access**: Add user | 3 |
| `ee: ImapProviderForm` | **Authentication type**: Password / app password, Authorize URL, Token URL, OAuth client ID, OAuth client secret, OAuth scopes | 4 |
| `ee: marketplace/ContractItemMarketplacePanel` | **Pricing source**: Pricing policy, Repricing timing override, Supplier offer cost basis, Cost authority override, Agreed fixed unit price, Contract currency | 4 |
| `ee: marketplace/MarketplacePricingPoliciesPanel` | **Pricing mode**: Target gross margin (%) — strictly below 100%, Fixed unit sell price | 3 |
| `ee: marketplace/ProductMarketplacePanel` | **`product-offer-authority`**: Link an unmapped supplier offer (optional). **Link an unmapped supplier offer (optional)**: Vendor / distributor, Offer name, Supplier SKU / offer code, Commitment, Billing term, Currency | 3 |
| `ee: settings/account/AiUsageSection` | **Enable auto top-up**: Threshold (credits), Pack to purchase | 4 |
| `ee: settings/billing/StripeImportChoice` | **Import into**: `stripe-import-client`, Billing profile, Billing profile name. **`stripe-import-client`**: Billing profile. **`stripe-import-mode`**: Billing profile name, Client name, Billing email | 4 |
| `ee: settings/email/ManagedEmailSettings` | **Outbound provider**: Domain, Sending mailbox, SMTP host, Port, Username, Password, From address, Sender display name, Use implicit TLS (SSL on connect, typically port 465), Require STARTTLS upgrade (ports 587 / 25), Verify server certificate, Send test to (optional) | 4 |
| `ee: settings/integrations/DattoRmmIntegrationSettings` | **Platform**: API URL. **Site**: `RmmUserContactMappingPanel` | 4 |
| `ee: settings/integrations/entra/EntraSharedDirectoryEditorDialog` | **Provisioning mode override**: Workflow target | 3 |
| `ee: settings/integrations/HuntressIntegrationSettings` | **Close tickets when Huntress closes the incident**: Closed status | 4 |
| `ee: settings/integrations/MarketplaceIntegrationSettings` | **Provider**: … (optional), Stream, Account scope, Provider namespace | 3 |
| `ee: settings/integrations/salesbuildr/SalesbuildrIntakeSettings` | **`salesbuildr-intake-enabled`**: One-time products, Board for the order tickets, Recurring lines, Mark the linked opportunity as won, Create products that AlgaPSA does not have, Service type for new products. **One-time products**: Board for the order tickets. **Create products that AlgaPSA does not have**: Service type for new products | 4 |
| `ee: settings/integrations/salesbuildr/SalesbuildrOpportunityConflictDialog` | **`salesbuildr-conflict`**: Reason, Notes | 3 |
| `ee: settings/integrations/salesbuildr/SalesbuildrSyncSettings` | **Send stock levels**: How stock is sent, `salesbuildr-location`, Salesbuildr location ID. **How stock is sent**: `salesbuildr-location`, Salesbuildr location ID. **Sync opportunities both ways**: Create opportunities in AlgaPSA that start in Salesbuildr, Stage is not synced | 4 |
| `ee: settings/integrations/UniFiCredentialsPanel` | **Connection mode**: Controller URL | 3 |
| `ee: settings/policy/PolicyManagement` | **Template**: Client, Board. **Constraint (optional)**: Redacted fields. **`authorization-bundle-assignment-target-type`**: Select. **Use synthetic record scenario**: Owner user ID (optional), Client (optional), Board ID (optional), Client visible | 3 |
| `ee: settings/security/ScimProvisioningSettings` | **Accept provisioning requests**: `scim-connection-card`, `scim-health-card`, `scim-entra-mapping-card`, `scim-linked-users-card`, `scim-unresolved-identities-card` | 4 |
| `ee: workflow-designer/DateTriggerStatusAgeFields` | **Repeat while in status**: Repeat every (days) | 4 |
| `ee: workflow-designer/WorkflowAiSchemaSection` | **Answer type**: Array items, Required, `FieldEditor` | 4 |
| `ee: workflow-designer/WorkflowDesigner` | **Trigger type**: Event category, Event, Date source, `DateTriggerStatusAgeFields`, Days, Timing, Local time, Timezone (optional), Payload schema ref (advanced). **Date source**: `DateTriggerStatusAgeFields`. **Workflow input data**: Schema version, Payload schema ref (advanced). **Operator**: `WorkflowActionInputFixedPicker`, Value, Values (comma separated). **Mode**: Days, Hours, Minutes, Seconds, Until input, Specific date & time. **Until input**: Specific date & time | 4 |
| `ee: workflow-designer/workflowReferenceSelector` | **Source scope**: Step, Field | 4 |
| `integrations: email/admin/EmailSenderRoutingCards` | **Sender**: I confirm the SMTP relay accepts this sender address. | 3 |
| `integrations: email/admin/OutboundEmailDiagnosticsDialog` | **Send a test email**: Send to | 3 |
| `integrations: email/forms/InboundEmailRuleForm` | **Action**: Extract from, Extraction, Occurrence, Start delimiter, End delimiter, Marker text, Pattern (capture group 1 is the client name), Match extracted value against, Destination (ticket defaults), Instruction, May skip emails, May assign clients, If no client matches, Fallback destination. **Extraction**: Occurrence, Start delimiter, End delimiter, Marker text, Pattern (capture group 1 is the client name). **If no client matches**: Fallback destination. **Match extracted value against**: Add "…" as an alias of | 4 |
| `integrations: email/ImapProviderForm` | **Authentication type**: Password / app password, Authorize URL, Token URL, OAuth client ID, OAuth client secret, OAuth scopes | 4 |
| `integrations: settings/integrations/GoogleIntegrationSettings` | **Use the Google OAuth client for Calendar too**: Calendar OAuth client ID, Calendar OAuth client secret | 4 |
| `integrations: settings/integrations/QboIntegrationSettings` | **Intuit environment**: QuickBooks client ID, QuickBooks client secret | 4 |
| `integrations: settings/integrations/QuickBooksDesktopIntegrationSettings` | **New product item type**: `qbd-setting` | 4 |
| `integrations: settings/integrations/RmmAlertAutomationSettings` | **Create ticket**: Board, Priority override, Assign to user, Ticket title template, Ticket description template, Notify users. **Auto-resolve ticket when alert clears**: Resolve status. **One-off**: Starts at, Ends at, Days, Start time, End time, Timezone | 3 |
| `integrations: settings/integrations/TacticalRmmIntegrationSettings` | **Authentication**: API key, Username, Password, TOTP code | 4 |
| `integrations: settings/integrations/TeamsIntegrationSettings` | **`teams-notification`**: `notification-channel-select` | 4 |
| `inventory: KitManager` | **Pricing mode**: Kit price (…) | 3 |
| `inventory: PurchaseOrdersManager` | **Product**: Serial numbers (one per line) | 3 |
| `inventory: StockLocationsManager` | **Type**: Client, Make this the default location | 3 |
| `inventory: StockUnitsManager` | **What are you restocking?**: Unit, Restock to location, Product, Quantity, Bill restocking fee to | 3 |
| `inventory: VendorBillsManager` | **Prefill from purchase order (optional)**: Vendor | 3 |
| `jobs: monitoring/ClearJobHistoryButton` | **Only delete jobs older than a set age**: Age in days | 3 |
| `msp-composition: reports/ScheduleReportDialog` | **Cadence**: Day of the week, Day of the month. **Client**: Internal recipients, Client contacts | 3 |
| `opportunities: detail/OpportunityDetailHost` | **Create an onboarding project (optional)**: Project name, Initial status, Start date | 3 |
| `opportunities: dialogs/CompleteActionDialog` | **Next step**: Next action, Due | 3 |
| `opportunities: dialogs/LoseOpportunityDialog` | **Reason**: Lost to | 3 |
| `opportunities: dialogs/StepEditorDialog` | **Give it a time (shows on the calendar)**: When, Length, Due | 3 |
| `projects: ClientPortalConfigEditor` | **Show phases**: `show-phase-completion`. **Show tasks**: Visible task fields | 3 |
| `projects: project-templates/TemplateStatusManager` | **Status scope**: (unnamed list) | 3 |
| `projects: project-templates/wizard-steps/TemplateStatusColumnsStep` | **Task statuses**: `ColorPicker` | 4 |
| `projects: ProjectMaterialsDrawer` | **Product**: Price currency, Serial / MAC (serialized product) | 3 |
| `projects: RemoveTeamDialog` | **Mode**: Member | 3 |
| `projects: staging/AddClientItemsDialog` | **What is it?**: Asset, Description, Quantity | 3 |
| `projects: staging/ReserveStagingDialog` | **Product**: Reserve from, Currency, Planned rate (per unit). **Reserve from**: Units (optional: leave empty to take the oldest) | 3 |
| `reference-data: dialogs/ConflictResolutionDialog` | **Skip this item**: Enter new name, Amount | 3 |
| `scheduling: schedule/AvailabilitySettings` | **`auto-approval-enabled`**: Technician must have availability configured for requested time, Client must have active contract (if service requires it), No scheduling conflicts with existing appointments, Respect buffer times before/after appointments. **Technician**: Default appointment duration (minutes), Buffer time between appointments (minutes), Approvers, `user-allow-client-preference`, … available, … start time, … end time. **Service to configure**: Allow booking without contract, Max appointments per day, Default appointment duration (minutes) | 3 |
| `scheduling: schedule/EntryPopup` | **Calendar**: Assigned users, Private entry (not visible to other users). **Assigned users**: Private entry (not visible to other users). **Recurrence**: Interval, End, End date, Occurrences, Workdays only (Mon-Fri, excluding holidays). **End**: End date, Occurrences | 3 |
| `scheduling: settings/time-entry/TimePeriodForm` | **No end date**: Last day of period | 3 |
| `scheduling: settings/time-entry/TimePeriodSettings` | **Frequency unit**: Start day, End of, End day, Start month, Start day of month, End month, End of month, End day of month. **End of**: End day. **End of month**: End day of month | 4 |
| `scheduling: time-management/time-entry/time-sheet/TimeEntryEditForm` | **Start time**: Contract line | 4 |
| `server: app/msp/service-requests/AnswerMappingSection` | **`service-request-answer-mapping-target-field`**: `service-request-answer-mapping-attribute-key`. **`service-request-answer-mapping-destination`**: `service-request-answer-mapping-asset-strategy`, `service-request-answer-mapping-asset-ref-question`, `service-request-answer-mapping-match-attribute`, `service-request-answer-mapping-match-question`. **`service-request-answer-mapping-asset-strategy`**: `service-request-answer-mapping-asset-ref-question`, `service-request-answer-mapping-match-attribute`, `service-request-answer-mapping-match-question` | 4 |
| `server: app/msp/service-requests/ServiceRequestAudienceEditor` | **`service-request-audience-mode`**: `audience-client-picker`, `audience-contact-picker`, Unavailable client | 4 |
| `server: app/msp/service-requests/ServiceRequestDefinitionEditorPage` | **Execution provider**: Board, Status, Not assigned, Category, Priority, Impact, Urgency, Ticket subject, Description prefix, Workflow ID, Workflow input mapping (JSON object), Form behavior config (JSON object), `SubmissionMappingPanel`. **Board**: Category, Priority, Impact, Urgency | 4 |
| `server: app/msp/service-requests/submit/SubmitOnBehalfPage` | **Client**: `RequestServiceForm` | 4 |
| `server: co-managed/CoManagedPolicyEditors` | **Ticket visibility**: `co-managed-scope-boards` | 4 |
| `server: co-managed/CoManagedSeatBoardPicker` | **Board**: Can create tickets | 4 |
| `server: forms/builder/FormBuilderVisibilityRules` | **Operator**: Value | 4 |
| `server: settings/general/ChecklistRuleMatchers` | **Operator**: Client, Value, Values | 3 |
| `server: settings/general/ClientPortalSettings` | **Side panel color**: Custom side panel color | 4 |
| `server: settings/general/InteractionTypeSettings` | **Skip this item**: Import with different name | 3 |
| `server: settings/mcp/McpServerSettings` | **Provider**: Entra tenant ID, Identify agents by, Issuer, Signing keys URL | 4 |
| `server: settings/migrations/MigrationJobsHome` | **Import source**: Spreadsheet records represent, Import method, Snipe-IT base URL, API token, Source account key, Use a saved connection, Name for this connection, `MigrationConnectForm`. **Import method**: Snipe-IT base URL, API token. **Use a saved connection**: Name for this connection, `MigrationConnectForm` | 3 |
| `server: settings/security/AdminWebhooksSetup` | **Auth method**: Signature header, Bearer token, Allowed IPs / CIDRs, Query parameter, Path token. **Handler type**: Action, Workflow | 3 |
| `sla: BusinessHoursSettings` | **24/7 schedule (always available)**: Daily hours, `day-start`, `day-end` | 3 |
| `surveys: triggers/TriggerForm` | **Trigger type**: Boards, Priorities | 3 |
| `tickets: BulkChangeStatusDialog` | **Status**: Resolution comment, Mark as internal | 3 |
| `tickets: cannedResponses/CannedResponseEditor` | **Available to**: Team, Board | 4 |
| `tickets: QuickAddCategory` | **Parent category (optional)**: Board | 3 |
| `tickets: QuickAddTicket` | **Client**: Contact, Location, Copy checklist items (unchecked), Contact group (only when the client has groups). **Board**: Category, Priority, Impact, Urgency | 3 |
| `tickets: recurring/RecurringClientOverridesDialog` | **Override**: `BoardStatusFields`, `AssignmentFields`, Contact, Location | 3 |
| `tickets: recurring/RecurringTicketEditor` | **Override**: `BoardStatusFields`. **`asset-rule-enabled`**: `skip-no-assets` | 4 |
| `tickets: settings/BoardNotificationRuleCard` | **Unassigned ticket escalation**: Threshold (minutes), Repeat every (minutes), Max reminders | 4 |
| `tickets: settings/BoardsSettings` | **Ticket status setup**: Copy ticket statuses from, Status name, Closed, Default, Client portal users can select this status. **Skip this item**: New name | 3 |
| `tickets: settings/CategoriesSettings` | **Source board**: `copy-category`. **Skip this item**: New name | 3 |
| `tickets: ticket/bento/BentoTimelineTile` | **Schedule**: Publish at | 4 |
| `tickets: ticket/bento/TicketBentoLayout` | **Client**: Contact group (only when the client has groups) | 4 |
| `tickets: ticket/ExternalLinkFields` | **System**: Realm | 3 |
| `tickets: ticket/TicketConversation` | **Marked as internal**: Schedule, Publish at | 4 |
| `tickets: ticket/TicketMaterialsCard` | **Product**: Price, Serial / MAC (serialized product) | 4 |
| `tickets: ticket/TicketProperties` | **Remove all team members**: `team-member`. **Client**: Contact group (only when the client has groups) | 3 |
| `tickets: TicketImportDialog` | **Resolution**: Client type, Client, Priority, Status, Category, `UserPicker`, Team, Contact | 3 |

## Tick boxes and typeface

Decided by the operator on 2026-12-31. The rules are in
[Tick boxes, radios and switches](../ui/design_guidelines.md#tick-boxes-radios-and-switches) and
[Typeface](../ui/design_guidelines.md#typeface).

Counted in the `.tsx` files that the lint rules cover, outside `packages/ui`, `packages/ui-kit`,
tests and stories.

| | Before | After |
|---|---|---|
| Raw checkboxes | 38 in 22 files | 0 |
| Raw radios | 38 in 17 files | 0 |
| `font-mono` | 339 lines in 161 files | 0 |
| `fontFamily` set by a screen | 4 in 3 files | 0 |
| Raw `<code>`, `<pre>` and `<kbd>` | 146 | 0 |

- Three controls that act at once became a `Switch`: ticket creation in the Huntress mapping table,
  asset sync in the NinjaOne mapping table, and the workflow toggle. The five inventory ticks in
  `QuickAddProduct` stay tick boxes, because they wait for Save when a product is new.
- Amounts, quantities, dates, durations, sentences and labels lost monospace. Numbers have
  `tabular-nums` instead.
- Code blocks have one look, from `CodeBlock`. The dark blocks of the workflow run page are light now.
- Both rules have no ceilings: `ui-raw-choice` is an error everywhere, `ui-typeface` starts with an empty list.

**Left as it is**

| What | Why |
|---|---|
| The appliance setup console (`ee/appliance`), the extensions (`ee/extensions`), the SDK samples and the internal automation tool | They are separate apps that do not load `@alga-psa/ui`, and no interface check covers them |
| The code editors (Monaco) | Monaco measures the width of its font, so it keeps its own |
| Labels and slips printed from `.ts` templates | They are documents, not screens, and set the font of identifiers on purpose |

## Date and time fields

Decided by the operator on 2026-12-31. The rules are in
[Date and time fields](../ui/design_guidelines.md#date-and-time-fields).

Counted in the `.tsx` files that the lint rules cover, outside `packages/ui`, tests and stories.

| | Before | After |
|---|---|---|
| Browser-native date and time fields | 26 in 15 files | 0 |
| `ui-native-date` | 25 allowed by the baseline | No baseline: every occurrence is an error |
| `DatePicker` and `DateTimePicker` with words as placeholder | 84 | 7 |

The seven that keep words are places where empty means something (no due date, no time, ongoing) and
list filters without a label.

**Differences that are gone**

| What | Before | Now |
|---|---|---|
| Empty field | "Select date", "Pick a date", the label again, or the shape | The shape, in the reader's language |
| Empty time | An example, "9:00 AM", that looked like a value | "h:mm am" or "hh:mm" |
| Clear cross | Not in `TimePicker`, not in the range pickers | Available in all of them, on both ends of a period |
| Format, clock and typing set per screen | `displayFormat`, `timeFormat`, `collapsible`, `allowManualInput`, class overrides of the range picker | Removed |
| Panel on a phone | Could be taller and wider than the screen | Stays inside; the times scroll |

**Left as it is**

| What | Why |
|---|---|
| Two native dates in the SoftwareOne extension (`StatementsList.tsx`) | A separate app that does not load `@alga-psa/ui`; no interface check covers it |
| Widths set by screens (`w-40`, `w-32`, `max-w-[12rem]`) and red borders set through `className` in the contract and tax rate dialogs | Layout and validation of those screens, not the look of the field |
| Screens that turn a picked day into text through `toISOString()`, for example `QuoteForm` and `CustomTypeFieldsPanel` | It can store the day before for people east of UTC. Moving them to `dateToString` changes what is stored, so it is a fix of its own |

**Open**

- Whether start and end pairs become one period control. 43 pairs in 41 files use two fields. The
  proposal is the period control for the 12 filters and reports, and two fields for contracts and
  forms, where each end has its own rules.
- Which of the 58 date fields without a clear cross get one. The list is with the change that
  introduced this section.
