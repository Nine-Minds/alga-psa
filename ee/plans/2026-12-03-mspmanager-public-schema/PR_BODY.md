Settings > Migrations accepts complete N-able MSP Manager and ConnectWise PSA
export sets and converts them server-side before configuration, preflight,
and apply. Operators can select Generic, N-able MSP Manager, or ConnectWise
without renaming native headers or preparing an AMP package in a terminal.
Missing, duplicate, unrecognized, and oversized files produce actionable
errors. Generic CSV/XLSX and existing AMP uploads remain available.

Ticket statuses, priorities, categories, and subcategories follow the selected
board's existing configuration rules. Changing boards clears incompatible
defaults and source mappings; saved mappings reload with the same constraints.
Configuration, preflight, and application validate board consistency on the
server as well.

AMP 2.1 carries ticket dates, comment dates and authors, and searchable source
ticket numbers while retaining AMP 2.0 reader compatibility. Invalid historical
dates fall back with a warning. Source numbers use origin links, leaving Alga's
ticket number under model control. Imports preserve references and comment
visibility, create no Alga users from source authors, remain silent, and retain
ledger idempotency. Preflight and results report carried history.

The pure MSP Manager connector accepts saved JSON, CSV, and XLSX feeds. A
separate GET-only CLI pull supports paging and in-memory credentials. Its
descriptor and documentation declare omitted entities, including credential
knowledge-base items, which are never read or exported.

A runner failure before the migration handler starts previously left the
migration queued indefinitely. The job readers now reconcile a terminal
runner failure into a visible failure with configuration and preflight recovery.
Reconciliation preserves active handlers, staged records, saved mappings, and
the identity ledger. Handler claims and completion writes belong to the queued
attempt; internal preflight keeps that attempt applying, and late or duplicate
deliveries cannot overwrite a newer attempt.

Ticket details and external-link lookups withhold imported identifiers and
all their derived labels and URLs when field policy hides the identity. Link
writes also refuse responses that would disclose a denied identity. The portal
appointment picker checks ticket-read permission and applies the established
board/contact/billing-profile visibility filter before limiting records or
loading origin identifiers.

Latest validation: 86 tests passed across nine focused suites: spreadsheet
route, source-selector UI, upload errors, board configuration, configuration
UI, results navigation, preflight recovery, dispatch, and runner recovery.
The route tests use real converters and synthetic exports to check history,
references, source numbers, visibility, stable identities, input validation,
cleanup, and the existing generic/N-able/ConnectWise paths. Mapping tests cover
board switching, saved selections, and invalid combinations. Earlier importer,
connector, CLI, PostgreSQL history, silence, and idempotency validation remains
in the card ledger; those suites were not repeated in this check. Visible text
uses the established locale workflow. No full test suite or CI polling was run.

Actual browser apply remains unverified; this card is not ready. A fresh
tenant-scoped, read-only check of the disposable mc5 database found both
reported migrations failed, with linked runners reporting a timeout waiting
for the application server to complete the forwarded job. The later retry has
no migration started_at. The current runner and Temporal identifiers are in the
operator handoff. Recovery is visible, but successful application is still owed.

The app still owns port 3105 and the original worker still has local database,
Redis, and Temporal connections. Signal-permission checks for both processes
return EPERM, preventing a controlled restart from this session. The app log
records missing credential-vault encryption configuration; the worker build
marker predates the current branch. These are environment repair leads, not
proof of the timeout's cause. Host assistance is needed to verify the slot's
configuration and restart a consistent app/worker pair with isolated event
delivery. Shared services were not modified.

The latest operator instruction reserves the full browser walkthrough for the
pipeline; no browser was driven in this check. After environment recovery the
pipeline must upload the raw N-able feeds, exercise board selection/reset,
preflight, complete apply, inspect ticket/comment history and author display,
verify source-number search and silent behavior, and rerun idempotently.
ConnectWise remains in the browser acceptance scope. Queue acceptance and
passing route tests do not establish completed browser application.

A run against a real MSP Manager account is still owed. Public-schema checks
and stub-server tests do not substitute for that run. Fixtures and documentation
contain no customer exports, credentials, tenant identifiers, or local sample
paths. Workspace import safety policies remain unchanged.

Out-of-scope follow-ups:

- Map source technicians to Alga users and source queues to boards at preflight.
- Import time entries and attachment bytes into an existing tenant;
  MigrationStager continues to refuse these outside workspace import.
- After merge/deploy, the operator validates a real-account pull and counts
  before customer import and communicates the migration timeline.

No push, merge, production action, or background agent was used. Pre-existing
untracked files were preserved. This check created no external resources and
changed no database or service state. The prior handoff also records a
replacement worker that could not be signalled; host recovery should account
for it before restarting the slot.
