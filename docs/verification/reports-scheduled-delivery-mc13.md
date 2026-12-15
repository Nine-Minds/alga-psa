# Scheduled report delivery: ReportsHub port

Merged `origin/main` at `cce9c39229e5f171ab1a429656ef029ed7c46b3e`
into `feature/reports_scheduled_delivery` on 2026-12-15. The retired grid and
its retired tests remain removed. Unrelated main changes are retained.

## Behavior and coverage

Schedule appears beside Print/CSV for a supported selected report only after
its server capability check succeeds. Switching reports closes the create
dialog. Saving refreshes the accessible Scheduled reports region. Management
retains ownership and report-access checks; Delete additionally requires its
own permission. Run history requires management permission.

The eight delivery runners remain: ticket-workload, ticket-aging,
email-channel-health, time-utilization, team-performance, employee-utilization,
project-hours and deferred-revenue. Their titles, products, tiers, permission
requirements and window modes now derive from the authoritative report catalog.
The server calls `assertReportAccess` for owners, viewers and internal
recipients. This includes Deferred Revenue's billing permission and main's CE
versus EE tier behavior. Tenant-wide delivery retains the approved unrestricted
client-scope requirement. Recipients and viewers must also cover the owner's
employee roster; self/team documents identify that scope in their notes.

Delivered internal links name `/msp/reports/<id>` and the resolved dates or month;
project-hours has no date parameter. Contacts never receive live-report links,
and financial reports remain prohibited for contacts. Permission exceptions
thrown during execution now pause the schedule before any delivery, as returned
refusals already did. Notification opt-outs and in-memory Buffer attachments
are preserved.

**Coverage gap:** main's other ten reports have no delivery runner in this card,
so Schedule is hidden for SLA, CSAT Dashboard, CSAT Analytics, Contract Reports,
Profitability, Spend by Billing Profile, Opportunity Pipeline, Inventory Margin,
Inventory Write-offs and Inventory Ghost Usage. Their existing hub modules and
links remain available under main's access rules. No other card's report was
built here. The future client service summary still needs its catalog entry
and delivery descriptor/runner before it can be scheduled.

## Verification

- Reporting catalog/access/scheduling tests: 257 passed initially; the final
  scheduling/lifecycle selection passed 161 tests, including nine new executed
  CRUD/permission cases. These selections overlap and are not additive.
- Reports render tests: 95 passed, including four new hub scheduling cases.
  The final hub/dialog/list selection passed 39 tests after accessibility edits.
- Delivery handler: 28 passed, covering CSV Buffer content, PDF presence,
  internal/contact links, dated/monthly/life-to-date links, owner revocation,
  recipient skips, notifications and bounded failure handling.
- Dispatcher: 8 passed; enqueue/Temporal wiring: 4 passed; CE maintenance
  cadence/registry parity: 13 passed; email template locale parity: 4 passed.
- Shared and Temporal tenant deletion manifests: 12 tests passed in each.
- Migration lint against origin/main: zero violations, two justified annotations.
- Reports translation audit for af/de/es/fr/it/nl/pl/pt/sv: zero untranslated
  values and zero forbidden terms (580 keys each). Human review is not claimed.
- TypeScript check of the changed reporting actions, ReportsHub and delivery
  handler, including their imported source graph: passed. The full server
  typecheck exhausted the default 8 GB Node heap; it is not reported as passing.
- Diff whitespace check against origin/main: passed. Existing whitespace in
  unrelated files brought in from main was left intact.

The focused typecheck extended server/tsconfig.json with incremental disabled
and those three source files as its include list, using a 12 GB Node heap.
Tests use mocked database/email/browser boundaries; this is not evidence of an
SMTP delivery or a migrated database run.

## Browser setup diagnosis

The existing worktree `.mc-dev.log` records a Turbopack instrumentation failure:
`@alga-psa/core/jobEnqueue` resolved to `packages/core/src/jobEnqueue`, which does
not exist. The implementation lives in `src/lib/jobEnqueue.ts`, but its package
subpath was not exported. Added the export; main's generated Turbopack and
Webpack aliases now map it to the source/compiled paths. A wiring test pins it.
The same log also contains Postgres/Redis connection failures and repeated
HTTP 500 responses on the sign-in route; it does not prove that the missing
export was the only cause of those responses.

No runtime is provisioned for this card. No app/browser load was attempted,
no screenshot was taken, and localhost:3000 was never accessed. Actual browser
verification remains for the pipeline with an isolated, provisioned runtime.
No containers, databases, external artifacts, agents, or scheduled follow-ups
were created. Nothing was pushed.
