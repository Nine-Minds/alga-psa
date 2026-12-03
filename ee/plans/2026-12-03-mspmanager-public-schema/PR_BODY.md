MSP Manager exports enter Settings > Migrations as a complete feed set and
continue through board-scoped configuration, preflight, and apply. AMP 2.1
carries ticket dates, comment dates and authors, and searchable source ticket
numbers. Generic spreadsheet and AMP uploads remain available.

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

Validation in this repair: 49 focused tests passed, covering dispatch,
reconciliation, stale completions, duplicate delivery, retry navigation,
source-number field restrictions, and restricted appointment records. The
19 tests affected by the final adjustments passed again. A targeted TypeScript
check covering the changed modules and their imports passed, as did the worker
build and git diff checks. The existing Temporal integration fixture now sends
the same attempt identity as application dispatch. Its full forwarding scenario
was not rerun here. Earlier importer, connector, CLI, upload, board-mapping,
PostgreSQL history, silence, and idempotency results remain in the card ledger.
The recovery UI reuses existing translated steps and failure labels.

Actual browser apply remains unverified; this card is not ready. The existing
mc5 migration was recovered without replacing it and retried through the real
authenticated application actions. That runner reached a terminal forwarding
timeout without starting the handler; the new reader reconciliation surfaced
the failure on the existing migration. No imported records were created by
that retry. Its private job and runner identifiers are in the operator handoff.

The worker rebuilt successfully, but sandbox signal permissions prevented
stopping the original app and worker, so a consistent isolated app/worker pair
could not be established. The original app retained port 3105; its startup log
also records missing credential-vault encryption configuration before event
subscriber initialization. The sole quick headless render attempt failed at
Chromium startup with a macOS Mach-port permission error. The pipeline still
owes raw-feed upload, board switching, completed apply, retained history and
source-number search, silent behavior, and an idempotent rerun after the slot's
environment is repaired. Queue acceptance is not apply acceptance.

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
untracked plan directories were preserved. The slot-specific temporary Redis
container was removed and its environment-file changes restored. A replacement
worker launched in this worktree could not be signalled by the sandbox; the
operator must stop that process along with the original slot processes before
restarting the environment.
