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
same registration, so the hub's button and that screen's own Export produce the same file.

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
   refused by the route and by the action. Consequence beyond the hub: on Enterprise builds, a tenant that
   resolves to `essentials` (unlicensed self-host) or `solo` loses the SLA settings dashboard tab and the
   three `/msp/surveys` screens, because the `sla`, `csat-dashboard` and `csat-analytics` entries floor at
   `pro`. Those screens had no tier gate before. They now render a translated "not included in your current
   plan" sentence rather than failing. CE is unaffected throughout (no tier check; the subject is `pro`).
   `/msp/inventory/{margin,write-offs,ghost-usage}` are the one exception: they gate for the first time on
   internal-only, `inventory:read` and the client-scope refusal, but **not** on the plan floor
   (`canOpenReportOutsideHub`). Nothing else in the app gates inventory on the plan and their nav items are
   not tier-gated, so applying the hub's new floor there would have taken away three pages that worked the
   day before. Their hub URLs still answer the floor.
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
   rows, and the pane says so. Against default grants that means: Admin and Project Manager keep the whole
   roster, **Manager** sees their own team, and **Finance, Dispatcher and Technician** see only themselves.
   Reading `read_all` on its own would have been the wrong predicate — the catalog grants it to Technician
   and withholds it from Manager, so it would have handed the roster to the technicians and taken it from
   the people who approve their timesheets. `read_all`'s own description says it only widens `approve`.
8. **Two gaps closed on the way**: `getSurveyMetrics` returned the CSAT dashboard's headline metrics with no
   permission check, no internal-only check and no narrowing — it now answers to the `csat-dashboard` entry
   like the rest. And the opportunities **dashboard** pipeline snapshot read `opportunities` unnarrowed while
   its sibling Reports tab was narrowed, so a client-restricted viewer saw every client's pipeline on one
   screen and only their own on the other; both now read through the same scoped handle.

9. **SLA and CSAT are PSA-only entries.** `/msp/surveys` is an upgrade boundary for AlgaDesk and
   `/msp/settings/sla` does not exist there, so listing those reports for AlgaDesk would have sent the
   viewer from the side list into an upgrade wall. A contract test now pins every entry's `products`
   against the product-surface registry and the capability its feature belongs to.

## Operator notes

No migration: every permission reuses an existing RBAC resource (`reports`, `ticket`, `billing`,
`billing_profile_report`, `inventory`, `opportunities`, `time_sheet`). No infra change.

Worth telling support that some roles will lose report visibility by design — items 1, 2, 3, 6 and 7 above
are the ones a customer is most likely to notice — and worth a note on alga-2026-0003028 that the side-list
layout, the pop-out and per-role report hiding shipped.

## Operator review items from the round before

- *"Can we display these here instead of linking, but keep the old locations?"* — done: the six
  reports that used to be links are mounted in the detail pane, and `/msp/surveys/dashboard`,
  `/msp/surveys/analytics`, `/msp/inventory/{margin,write-offs,ghost-usage}` and the client billing view
  are all unchanged.
- *"Deferred revenue uses the wrong calendar picker"* — the native month input is gone, in the hub header
  and in the report's own standalone control.
- *"No date range picker in the SLA report or the Opportunity report"* — SLA now takes the hub's window
  (and its actions filter by both bounds); the pipeline is a snapshot, so the header names the window it
  covers rather than offering a control that would filter nothing.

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
