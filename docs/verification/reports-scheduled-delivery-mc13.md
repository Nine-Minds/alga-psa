# Scheduled report delivery: review fixes

## December 15 review follow-up

- Added `next_run_timezone` in migration
  `20261215120000_report_schedule_timezone.cjs`. Create, edit and resume store
  the timezone alongside the computed instant. Dispatch reconciles a changed
  timezone before claiming, preserving the pending calendar date so a report
  already sent this week/month does not send again after a timezone change.
  Overdue rebased occurrences remain claimable; unknown timezone provenance
  starts a future cadence. The guarded update compares both the prior instant
  and timezone, preserving concurrent claim protection.
- The existing five-minute fan-out now selects tenants with active schedules,
  including future ones: a timezone change can move a send earlier than its
  stored instant. Paused schedules remain excluded. No settings-writer coupling
  or rendered-artifact storage was added.
- Ticket Aging attachment rows translate fixed age and response labels. Hours,
  minutes and percentages use the document locale's number/unit rules. Added
  the missing response-state label in all 12 report locales, including generated
  pseudo-locale values. Existing customer-defined labels remain unchanged.
- Focused validation: 171 distinct tests passed across 10 files covering
  scheduling/store, CRUD, attachment documents, delivery/dispatch and CE/template
  parity. New cases cover the reported UTC-to-New-York duplicate, eastward
  changes, changes after a successful claim, concurrent rebases/claims, monthly
  clamping, DST, and German/French CSV and PDF HTML source.
- Migration lint and whitespace checks passed. All 593 report translation keys
  and interpolation tokens match across 12 locales; pseudo-locales match the
  generator. The changed-file TypeScript check passed; its imported dependency
  graph reported 17 diagnostics outside this change, so this is not a full
  repository typecheck pass. Database-backed concurrency, PostgreSQL/Citus and real PDF
  rendering were not rerun in this follow-up; no runtime was provisioned. No
  browser, container, database or external artifact was created.

The sections below record the preceding implementation round.

The ReportsHub port from commit a7471c5a44 remains intact. This round fixes the
reviewed delivery defects and adds scheduling for all 18 reports currently in
the authoritative hub catalog. No retired grid, report builder, saved views or
client service summary was introduced.

## Behavior

- CSV uses the existing formula-safe report serializer, including headings,
  notes and customer-controlled cells. Numeric values remain numeric.
- Each rejected dispatch enqueue is recorded and conditionally restored for a
  subsequent tick, without abandoning the remaining claimed schedules. Five
  consecutive failures pause the schedule. Recovery does not overwrite a
  schedule whose next occurrence was changed by an intervening edit.
- A paused cadence job exits before report execution. An explicit manual send
  still runs the full owner and recipient checks. Failed attempted deliveries
  count as a failure even when other recipients opted out.
- Cadence and relative report windows use the tenant calendar. An async-local,
  server-only execution clock gives existing helpdesk actions that same date
  and timezone when they clamp ranges. Normal hub requests keep viewer-clock
  behavior. Ticket Aging attachments explain their current-snapshot counts.
- Schedule descriptors carry strict parameter schemas and filter declarations.
  Spend by Billing Profile requires a client and can compare periods. Survey
  technician/template and Ghost Usage board/category filters have named choices
  from a report-gated, tenant-scoped action. Editing preserves filter values.
- Per-client capability discovery permits opening the client picker; saving,
  reading, managing and delivering still require access to the selected client.
  Stored recipients who disappeared or lost access remain removable in Edit.
- The ten additional adapters call existing authenticated report actions. Their
  CSV builders were extracted into shared pure modules used by both live views
  and attachments. No screen data path was replaced. Inventory amount units
  are explicitly qualified in attachments.
- Covering-email title/window values are derived in the resolved template
  language, including tenant-template fallback. Attachments use the tenant
  language. Stored failures carry message identifiers/parameters for translation
  by each schedule viewer; raw unexpected exceptions stay in server logs.
  Deferred Revenue qualifications and the new notification names are translated.
- All current reports remain closed to client-contact delivery. The per-client
  spend report is financial. Financial reports cannot opt into contacts. The
  existing owner/recipient/management access rules, roster coverage checks,
  MSP Admin distinction, notification preferences, and management-only history
  remain enforced. Attachments stay in memory and links go only to internal users.

## Verification in this session

Focused selections passed **317 distinct tests** across incremental runs:

- Reporting/access/ranges/scheduling: 190, including hosted adapters and new
  formula-injection, parameter-validation, tenant-clock and localization tests.
  The final rerun of the three updated suites passed 67 tests.
- ReportsHub/dialog/list render tests: 41, including filter preservation,
  expanded catalog coverage and removal of revoked recipients.
- Delivery/dispatcher/CE cadence/template parity: 57.
- Shared export and hosted-view regressions: inventory 7, surveys 3, contract
  reports 2, profitability/spend/SLA 17.
- Focused TypeScript check: passed for the schedule actions, ReportsHub,
  delivery/dispatch handlers, notification preferences, and the new database
  tests, including their imported source graphs.
- Locale audits: no untranslated values, forbidden terms or structural errors
  in af/de/es/fr/it/nl/pl/pt/sv for msp/reports. All 592 keys and interpolation
  tokens match across en plus those languages and xx/yy; pseudo-locales match
  the generator exactly. This is not a claim of human translation review.
- Diff whitespace check: passed. No full production build or full suite ran.

## Database/runtime verification still required

Two required DB-lane tests were added and typechecked, **not executed here**:

- `packages/reporting/src/lib/schedulable/store.db.test.ts` races two real
  PostgreSQL transactions against a committed schedule and verifies one claim,
  then checks enqueue recovery and the persisted failed run.
- `server/src/test/integration/reportScheduleDelivery.db.test.ts` seeds the
  existing Deferred Revenue ledger fixture, runs the actual report composer,
  delivery runner and handler/store, and asserts CSV amounts plus a real
  headless Chromium PDF. Authentication/access and outbound transport are test
  boundaries; it captures attachments rather than sending external email.

These tests require the workspace runner's migrated disposable database; the
second also requires Chromium. No isolated runtime is provisioned for this
card, and no local PostgreSQL binaries were available. Migrated PostgreSQL/Citus
behavior, actual concurrent claims, actual PDF generation, SMTP, and live CE/EE
worker delivery are therefore not claimed as verified by this session. The
existing process-crash window between a successful claim and enqueue is not a
transactional outbox; this round recovers rejected enqueues, not arbitrary
process termination or ambiguous transport acknowledgements.

No app/browser load was attempted, localhost:3000 was never accessed, and no
containers, databases, external artifacts, agents or follow-ups were created.
Nothing was pushed. The Surveys Email Digest button and legacy ReportDefinition
scheduling field remain untouched. No operator deployment actions were taken.
