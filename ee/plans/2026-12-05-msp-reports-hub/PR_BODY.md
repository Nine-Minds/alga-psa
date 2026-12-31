# MSP Reports hub: master-detail layout, a URL per report, per-report permissions, CSV everywhere

Ticket: alga-2026-0003028 (PBNJ Consulting)

`/msp/reports` becomes the one home for reports in the MSP portal: a searchable side list grouped by
category, the selected report alongside it, and its own URL (`/msp/reports/<report-id>`, with the window in
the query string) so a report can be popped out, bookmarked or pasted to a colleague.

## What drives it

One catalog — `packages/reporting/src/catalog/reportCatalog.ts` — is the single definition of every
user-facing report: id, category, products, minimum tier, required permissions, range mode,
**client-scope behaviour** and **employee-scope behaviour**. The same entry decides three things, so
"hidden" and "inaccessible" can never drift apart:

- the hub list and its search corpus (`accessibleReports`, pure and client-safe),
- the `/msp/reports/<id>` route (an inaccessible id returns the *same* `notFound()` as an unknown one),
- every data action (`assertReportAccess` / `reportAccessRefusal`).

The old hardcoded `REPORTS` array and `Reports.tsx` are gone; each report is now its own module with a
`buildCsv`, so adding a report is one catalog entry plus one module. `ReportRegistry`/`ReportEngine` stays
what it was — the metric engine behind `billing.overview` and the platform reports — and the duplicate
query builder under `server/src/lib/reports` is deleted.

Reports that lived elsewhere are now in the catalog too: SLA attainment, CSAT dashboard and analytics,
Contract reports, Profitability, Spend by billing profile, Opportunity pipeline and the inventory trio.
Their existing locations keep working. The dashboard's "Reporting & Analytics" card now links to the hub
instead of raising a "coming soon" toast.

**All 18 reports are mounted in the hub** — none of them sends the reader off to another screen, which was
the whole point of asking for a side list with the report alongside. The two CSAT screens were async server
components, so their composition moved into self-fetching client views (`SurveyDashboardView`,
`SurveyAnalyticsView`) that both `/msp/surveys/*` and the hub mount; the inventory trio, Profitability and
Spend by billing profile are mounted as they are. A report that also has a richer screen keeps a quiet
"Open on its own screen" link in the detail header — the Opportunities drill-through, and Ghost Usage's
EE/AI triage lane, whose server actions live in `server/src` and so cannot be reached from a package. Spend
by billing profile carries a client picker in the pane, because that report compares the profiles *within*
one client and has no meaning until one is named.

**One range control per report, in the header, in the URL.** Every report that takes a window now gets the
hub's presets and custom span (`hostedRange`), and drops its own from/to form while hosted: SLA's selector,
Profitability's Start/End/Apply, Spend's and the inventory trio's date pickers. The three reports whose
window is not the reader's to choose — project hours (life-to-date), the contract book (live, revenue YTD)
and the pipeline snapshot (open now, won this quarter, closing within 30 days) — say so in the header where
the picker would be, instead of leaving a gap. Deferred revenue's month is the app's own `MonthSelect`
rather than the browser's `<input type="month">`, the one control in the hub that was not the app's, and
one that could be cleared out from under a month-scoped report.

Every mounted report has a CSV button next to Print, exporting the loaded summary and tables for the
current window and filters; the button stays disabled until an authorised payload has loaded, so there is
no export path around the gate. This card adds the CSV documents the newly mounted reports needed (margin,
write-offs, ghost usage, CSAT dashboard, CSAT analytics) and routes Spend's existing export through the
same registration, so the hub's button and that screen's own Export produce the same file. Cells are
escaped once, in one place, and a cell that reads as a spreadsheet formula is neutralised there (see the
security item below).

**Print, on every report in the hub.** The print stylesheet keeps only what is inside a print region, so
a report without one would have printed a blank sheet from the hub's Print button. SLA attainment and
Spend by billing profile had none — neither offered Print before — so both now render one from the same
document their CSV is built from (`PrintableDocument`), which is also why the printout and the export
cannot say different things. And Print is disabled, like Export CSV, until a payload has loaded: before
that there is no print region to print, whatever the report.

## Access changes — please read before deploying

These are deliberate. Some roles lose report visibility, and two screens that answered **any** signed-in
session no longer do.

1. **Deferred Revenue** now requires `billing:read` in addition to `reports:read`.
2. **SLA dashboard** (both `/msp/settings/sla?tab=dashboard` and the hub) now requires `reports:read` +
   `ticket:read`. Its actions previously accepted any signed-in session with no permission check at all.
3. **CSAT dashboard, analytics and the response log** (`/msp/surveys/*`) now require `reports:read` +
   `ticket:read`. Same story: previously any signed-in session.
4. **Tier is now enforced on the server**, not just hidden in the UI. A caller below a report's floor is
   refused by the route and by the action. CE is unaffected throughout (no tier check; the subject is
   `pro`), and so is every hosted tenant (`plan` NULL or `pro` both resolve to `pro`). The population this
   touches is an Enterprise build whose tenant resolves to `essentials` (unlicensed self-host) or `solo`.
   For them, these screens outside the hub are gated on the plan for the first time — none of them had a
   tier gate before, and each now renders a translated "not included in your current plan" sentence rather
   than failing:
   - `/msp/settings/sla?tab=dashboard` — the `sla` entry floors at `pro` (other SLA settings tabs are
     untouched);
   - the three `/msp/surveys` screens — `csat-dashboard` and `csat-analytics` floor at `pro`;
   - `/msp/billing?tab=reports` — Contract Reports and Profitability floor at `pro`, and so does Spend by
     billing profile, which the client billing view also mounts;
   - `/msp/opportunities?tab=reports` — the pipeline report floors at `pro`.

   `/msp/inventory/{margin,write-offs,ghost-usage}` go the other way: they gate for the first time on
   internal-only, `inventory:read` and the client-scope refusal, but the plan floor is **gone** — the
   catalog entries carry none (`INVENTORY_HAS_NO_PLAN_FLOOR`). The `solo` value they held in the pre-hub
   catalog array was a listing rule in the UI alone: it hid the card while the page it linked to answered
   anyway, and nothing in the app has ever gated inventory on the plan (no `TIER_FEATURES` entry, nav items
   not tier-gated, and `essentials` is defined as the Community Edition feature set, where these reports
   are part of inventory). Keeping it would have been a contradiction now that one entry drives the list,
   the route and the action: the page would load and its action refuse the figures. The visible effect is
   that an Enterprise tenant below `solo` now sees those three reports **listed** in the hub — reports it
   could already open from the Inventory sidebar — and no one gains a figure they could not already read.
5. **Client-portal users are refused by every hub data action**, independent of permissions — so a reports
   permission becoming grantable to a portal role later cannot open these up by accident. SLA and survey
   actions previously answered portal sessions.
6. **Client-restricted internal users** (a bundle rule limiting which clients they may read):
   - refused outright, with the catalogued reason, on **Deferred Revenue** (`unnarrowable_report`),
     **Profitability** (`raw_sql`), **Inventory Margin** and **Write-offs** (`not_client_attributable`) —
     in the hub *and* at `/msp/inventory/{margin,write-offs}`, which 404 for them now;
   - see **narrowed** numbers on Contract Reports, Spend by billing profile, SLA, CSAT, Opportunity
     pipeline and Ghost Usage — these previously showed full-tenant numbers.

   Note this differs from the approved plan, which listed Profitability as `narrowed`. The audit found every
   profitability fact query is hand-written `knex.raw` CTE SQL (`profitabilityReportActions.ts` lines 369,
   572, 692, 852, 933, 1020, 1094, 1181), which is the catalogue's `raw_sql` case: there is no table
   structure to hang a client predicate on. Showing a restricted viewer a margin total silently covering
   every client is worse than refusing it, so the entry is `unrestricted-only` until those queries are
   rebuilt as structured ones. Opportunity pipeline resolved the other way — the tenant manifest declares
   `opportunities` client-keyed by `client_id` — and is narrowed.
7. **The roster on Team Performance, Time Utilization and Employee Utilization now follows the rule that
   governs seeing someone else's time**, instead of `reports:read` alone. That rule is the one timesheet
   approval and time delegation already apply (`assertCanActOnBehalf`, `fetchTimeSheetsForApproval`):
   `time_sheet:approve`, widened to the whole tenant by `time_sheet:read_all` and otherwise limited to the
   people the caller manages (their teams plus their reports-to chain). Anyone else sees only their own
   rows. The pane says which of the three it got — "your own work only", or "your own work and the people
   you manage" — because the summary above the table is computed over exactly those rows, so a manager's
   unmarked team throughput would read as the whole tenant's. Against default grants that means: Admin and
   Project Manager keep the whole roster, **Manager** sees their own team (marked), and **Finance,
   Dispatcher and Technician** see only themselves (marked).
   Reading `read_all` on its own would have been the wrong predicate — the catalog grants it to Technician
   and withholds it from Manager, so it would have handed the roster to the technicians and taken it from
   the people who approve their timesheets. `read_all`'s own description says it only widens `approve`.
8. **Three gaps closed on the way**: `getSurveyMetrics` returned the CSAT dashboard's headline metrics with
   no permission check, no internal-only check and no narrowing — it now answers to the `csat-dashboard`
   entry like the rest. The opportunities **dashboard** pipeline snapshot read `opportunities` unnarrowed
   while its sibling Reports tab was narrowed, so a client-restricted viewer saw every client's pipeline on
   one screen and only their own on the other. And the inventory **dashboard**'s ghost-week tile called the
   ghost funnel with no predicate while the Ghost Usage report it leads to narrowed it — the same split.
   All three now read through the same scoped handle as the report they belong to. (The rest of the
   inventory dashboard is the shop's own stock and has no client to narrow to.)

9. **SLA and CSAT are PSA-only entries.** `/msp/surveys` is an upgrade boundary for AlgaDesk and
   `/msp/settings/sla` does not exist there, so listing those reports for AlgaDesk would have sent the
   viewer from the side list into an upgrade wall. A contract test now pins every entry's `products`
   against the product-surface registry and the capability its feature belongs to.

## Operator notes

No migration: every permission reuses an existing RBAC resource (`reports`, `ticket`, `billing`,
`billing_profile_report`, `inventory`, `opportunities`, `time_sheet`). No infra change.

Worth telling support that some roles will lose report visibility by design — items 1, 2, 3, 6 and 7 above
are the ones a customer is most likely to notice, and item 4 is the one a self-hosted Enterprise install
without a current licence will notice — and worth a note on alga-2026-0003028 that the side-list layout,
the pop-out and per-role report hiding shipped.

## Operator review items from the round before

- *"Can we display these here instead of linking, but keep the old locations?"* — done: the six
  reports that used to be links are mounted in the detail pane, and `/msp/surveys/dashboard`,
  `/msp/surveys/analytics`, `/msp/inventory/{margin,write-offs,ghost-usage}` and the client billing view
  are all unchanged.
- *"Deferred revenue uses the wrong calendar picker"* — the native month input is gone, in the hub header
  and in the report's own standalone control.
- *"No date range picker in the SLA report or the Opportunity report"* — SLA now takes the hub's window,
  and its actions filter by both bounds, the last day included; the pipeline is a snapshot, so the header
  names the window it covers rather than offering a control that would filter nothing.

## Review items fixed in this round

- **Print printed a blank page on SLA attainment and Spend by billing profile** — neither had a print
  region, and the stylesheet hides everything outside one. Both have one now, built from the document
  their CSV comes from, and the hub's Print button is disabled until a payload loads.
- **Deferred revenue opened on the current, part-finished month in the hub** — it now defaults to the last
  complete month, the same month the report has always opened on by itself (`defaultReportMonth`). A
  `?month=` that is not a real month is ignored rather than passed to the action as a validation error.
- **The contract book and the pipeline report were mounted without the hosted contract** — so the pane
  carried a second "Contract Reports" heading and a second Print button under the hub's own. Both now take
  the open-ended hosted window, which is how a snapshot report is told the hub owns the frame; their own
  screens are unchanged.

## Review items fixed in the round after that

- **Bucket Hours was narrowed on the wrong anchor** — `getBucketUsageReport` rooted its query at
  `contracts`, which the manifest keys by `owner_client_id`, while the report's grain is one row per client
  *assignment* and `bucket_usage` is keyed per `client_contracts.client_id`. A client-restricted viewer
  therefore lost every pooled contract (shared pools leave `owner_client_id` NULL, and `IN` excludes NULL),
  and an owned contract dragged in every other client's assignment through the joins. It now roots at
  `client_contracts as cc` and joins the contract from there, like its revenue sibling. The predicate is
  pinned by a test that drives the real narrowing machinery and records the column it emits.
- **The roster predicate was the inverse of the access change it was sold as** — see item 7 above: it is
  now `time_sheet:approve` (+ `read_all` to widen, otherwise the managed team), which is what timesheet
  approval reads, instead of `read_all` alone.
- **The inventory pages newly enforced the plan floor** — scope the plan did not ask for, and three pages
  that worked the day before would 404 for an Enterprise tenant resolving to `essentials`. They now use
  `canOpenReportOutsideHub`, which applies every catalog rule except the tier.
- **Pop-out dropped the window being read** — the pop-out button and the side-list links carried no query
  string, so a report read at 90 days or over a custom span re-opened at the default 30. All three places a
  URL is built (address bar, pop-out, side list) now share one expression for the window.

## Out of scope

No report builder, saved views or scheduled delivery. No new reports — other cards add warranty aging, AR
aging, SLA breach by technician and client, inventory value and client service summary, each as one catalog
entry plus a module.

## Review items fixed in the figures round

- **Hosted SLA and CSAT dropped the last day of the window the header named** — both take their bounds as
  query parameters rather than through `rangeConditionSql`, and compared a bare `YYYY-MM-DD` to a
  timestamptz column with `<=`, which Postgres reads as that day's midnight. On the default "Last 30 days"
  that silently excluded everything entered, sent or answered *today*: tickets missing from the tracked
  count and the breach split, invitations missing from the response-rate denominator, today's responses
  missing from the ratings and from "Recent responses"; a custom `2026-01-01 → 2026-01-31` reported 30 days
  rather than 31. Both now step to the following midnight through a shared `exclusiveEndBound`, which is the
  step `rangeConditionSql` already makes in SQL and inventory and Spend already make by hand.
- **The SLA settings tab and the hub disagreed under one label** — the settings tab counted a whole 30 days
  back from *now* (31 inclusive days, end bound left open) while the hub asked for the 30 days ending today,
  so "Last 30 days" reported two different compliance figures depending on which screen you opened. Both
  mounts now resolve the preset to the same inclusive window.
- **The "your own work only" note named a permission the reader already had** — the gate is
  `time_sheet:approve` (widened by `read_all`), so a Technician holding `read_all` was told to obtain it.
  And the *partial* roster was unmarked: a Manager with `approve` saw Team Performance, Time Utilization and
  Employee Utilization narrowed to their managed team, with a summary computed over that subset and nothing
  on screen saying so. The payload now echoes which of the three scopes it used (`all` / `managed` /
  `self`) and the pane marks both narrowed cases, naming the rule rather than a permission.
- **Smaller things from the same pass** — Deferred Revenue no longer prints its own title and description
  inside the hub pane (the one report still duplicating the header); the SLA window label and the Spend
  print subtitle name their dates through the locale formatter instead of as raw ISO days; and
  `reportsPage.badges.planned`, `reportsPage.actions.comingSoon` and `reportsPage.actions.requiresTier` —
  left over from the pre-hub catalog cards and unreferenced since — are gone from all ten locales.

## Review items fixed in the plan-floor round

- **The inventory pages exempted the plan floor while their data actions enforced it** — the route said
  yes and the action said no, so on an Enterprise build resolving to `essentials` the page loaded, asked,
  and showed a red toast over an empty screen. The floor is now dropped in the catalog, the one place that
  decides it, rather than skipped at one of the three places that enforce it, and
  `canOpenReportOutsideHub` exempts nothing at all. See access item 4.
- **The ghost-week dashboard tile read unnarrowed** — see access item 8. Both readers now resolve the
  predicate through one helper, `ghostTicketNarrowing`, pinned for both by the enforcement contract test.
- **Refusals surfaced as a toast on the three inventory reports**, and the write-offs page swallowed one
  into `console.error` and rendered an empty shell. All three now show the action's own localised sentence
  in place of the report, like SLA and CSAT, and the page hands its refusal to the component instead of to
  a log. Profitability had the mirror-image problem: a plan floor or a client-scope refusal appeared under
  a destructive "Error Loading Profitability" banner, which reads as a fault rather than a boundary; it is
  now the plain sentence, while real load failures keep the alert.
- **The last two hosted panes drawing their own chrome** — Profitability's `<h3>` and description, and the
  pipeline report's intro row, both under the hub's own header. (Profitability keeps the sentence
  explaining which dates each figure is filtered by, which the hub header does not say.)
- **One integration suite was left to probe a tenant it cannot see** —
  `reportsExportsClientScope.integration.test.ts` calls three now-gated actions, and the gate reads the
  product and plan from the admin connection rather than from the suite's test database. Both probes are
  now stood in for, so the suite measures the client-scope rule it is about; deferred revenue's refusal
  still comes from the real assertion.

## Review items fixed in the boundary round

- **The two billing screens still read a refusal as a fault** — the round above fixed Profitability and the
  inventory trio, but `ContractReports` and `SpendByBillingProfileReport` classified *any* returned action
  error as a load failure and showed it under a destructive "Error Loading Reports" alert. That is the
  screen behind access item 4's `/msp/billing?tab=reports` line, and the screen the client billing view
  mounts Spend on, so an Enterprise tenant resolving below the floor (and a client-restricted viewer
  picking a client outside their scope on Spend) got a red failure where the sentence belonged — and
  because Profitability is a sub-tab *inside* `ContractReports`, its own boundary state was unreachable
  there. Both now split refusals from failures with the shared `isReportAccessRefusal`, exactly as SLA,
  CSAT, the inventory trio and Profitability do: the catalogued sentence stands in for the report, real
  failures keep the alert and the pickers that can fix them.
- **The reports mapper claimed two Postgres codes the inventory reports answer better** — the shared
  `reportingActionErrorFrom` ran first in `inventoryReportingActions`, so a malformed window on Margin or
  Write-offs read "One of the selected report records is invalid" instead of "Choose a valid report date
  range", and a vanished reference spoke of "report records" rather than inventory ones. Both messages were
  localised either way; neither named the control the reader has to touch. The two code branches now run
  before the shared mapper, which still owns every catalogued refusal.
- **CSV filenames carried a slugged translation** — the six helpdesk modules built the filename from the
  localized window label, so es/pt/fr downloaded `time-utilization-ltimos-30-d-as.csv`. The window now goes
  into the filename as calendar days (`last-30d`, `2026-01-01-to-2026-01-31`) while the on-screen and print
  header keep the translated sentence.

## Browser-check item fixed

- **Spend by Billing Profile went silent in the hub once a client was picked.** The report applies the
  billing-profile invisibility rule (decision D6/F058) by rendering nothing at all for a client billed
  through a single profile — right on a client's billing view, where a profile feature must not exist for
  a client that has no segments, and wrong in the hub, where this report *is* the detail pane. The reader
  had chosen the report by name and named a client, and got a blank pane below the picker with Print and
  Export CSV disabled forever and no word why; almost every client is a single-profile client, so that was
  the common case, not an edge. Hosted, the pane now says which case it is: the client's only profile
  named, a client with no profile at all, or a profile read that failed (with a Refresh, because that one
  is a fault and not a boundary). Standalone the report still renders nothing, so the invisibility rule is
  untouched where it belongs — pinned both ways by `spendByProfileSegmentation.test.tsx`. The hub's hint
  before the first pick now also says only clients billed through more than one profile have anything to
  compare, so the choice is informed rather than trial and error. Print and Export CSV stay disabled in
  these states, which is correct — nothing loaded, nothing to export — and now explained.

## Security item fixed

- **A report CSV could carry a live formula into the reader's spreadsheet.** The hub's cells come from
  text other people typed — a CSAT comment, a write-off reason, a client or service name — and Excel and
  Google Sheets evaluate a cell that opens with `=`, `+`, `-`, `@`, a tab or a CR as a formula when the
  file is opened. A respondent could have ended a survey with `=HYPERLINK("http://evil","Click")` and the
  dispatcher who exported the CSAT dashboard would have opened a working link, or worse. `csvCell` — the
  single escaper every report CSV in the hub goes through, including the exports converged onto it
  (deferred revenue, Spend) — now prefixes such a value with a single quote, the same guard the ticket and
  project-task exporters already applied, so it reads as text. A value that is *only* a number is left
  alone: it evaluates to itself, and a negative margin or write-off has to stay a number the reader can
  sum, whether it arrives as a number or as the string Postgres returns for a numeric column. Pinned by
  `packages/ui/src/lib/csv.test.ts` and, on the operator's own example, by a formula comment through the
  real CSAT builder in `surveyReportCsv.test.ts`.
