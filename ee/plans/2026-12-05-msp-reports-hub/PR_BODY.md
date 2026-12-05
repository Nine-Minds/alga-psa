# MSP Reports hub: master-detail layout, a URL per report, per-report permissions, CSV everywhere

Ticket: alga-2026-0003028 (PBNJ Consulting)

`/msp/reports` becomes the one home for reports in the MSP portal: a searchable side list grouped by
category, the selected report alongside it, and its own URL (`/msp/reports/<report-id>`, with the window in
the query string) so a report can be popped out, bookmarked or pasted to a colleague.

## What drives it

One catalog — `packages/reporting/src/catalog/reportCatalog.ts` — is the single definition of every
user-facing report: id, category, products, minimum tier, required permissions, kind (embedded or link),
range mode, **client-scope behaviour** and **employee-scope behaviour**. The same entry decides three
things, so "hidden" and "inaccessible" can never drift apart:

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

Every one of the 12 reports the hub **mounts** has a CSV button next to Print, exporting the loaded summary
and tables for the current window and filters; the button stays disabled until an authorised payload has
loaded, so there is no export path around the gate. The six `link`-kind entries — CSAT dashboard and
analytics, Spend by billing profile and the inventory trio — open the screen that owns them, and that
screen's export is unchanged by this card: Spend has its own CSV, while CSAT and the inventory trio still
have Print only. Giving those four a CSV means working on the screens that own them, which is its own card.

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
   plan" sentence rather than failing.
5. **Client-portal users are refused by every hub data action**, independent of permissions — so a reports
   permission becoming grantable to a portal role later cannot open these up by accident. SLA and survey
   actions previously answered portal sessions.
6. **Client-restricted internal users** (a bundle rule limiting which clients they may read):
   - refused outright, with the catalogued reason, on **Deferred Revenue** (`unnarrowable_report`),
     **Profitability** (`raw_sql`), **Inventory Margin** and **Write-offs** (`not_client_attributable`);
   - see **narrowed** numbers on Contract Reports, Spend by billing profile, SLA, CSAT, Opportunity
     pipeline and Ghost Usage — these previously showed full-tenant numbers.

   Note this differs from the approved plan, which listed Profitability as `narrowed`. The audit found every
   profitability fact query is hand-written `knex.raw` CTE SQL (`profitabilityReportActions.ts` lines 369,
   572, 692, 852, 933, 1020, 1094, 1181), which is the catalogue's `raw_sql` case: there is no table
   structure to hang a client predicate on. Showing a restricted viewer a margin total silently covering
   every client is worse than refusing it, so the entry is `unrestricted-only` until those queries are
   rebuilt as structured ones. Opportunity pipeline resolved the other way — the tenant manifest declares
   `opportunities` client-keyed by `client_id` — and is narrowed.
7. **Technicians without `time_sheet:read_all`** (the permission timesheet approval uses) now see only their
   own rows on Team Performance, Time Utilization and Employee Utilization, and the pane says so. They
   previously saw the whole roster's hours under `reports:read` alone.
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

## Out of scope

No report builder, saved views or scheduled delivery. No new reports — other cards add warranty aging, AR
aging, SLA breach by technician and client, inventory value and client service summary, each as one catalog
entry plus a module.
