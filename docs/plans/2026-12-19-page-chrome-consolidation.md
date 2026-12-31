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
- The task lists of projects, project templates and the client portal are not `DataTable`s and keep
  their own hidden-columns row.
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
