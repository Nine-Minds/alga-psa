MSP Manager exports enter Settings > Migrations as a complete feed set and
continue through board-scoped configuration, preflight, and apply. AMP 2.1
carries ticket dates, comment dates and authors, and searchable source ticket
numbers. The generic spreadsheet and AMP upload paths remain available.

This review follow-up prevents hidden source identifiers from disclosing tickets
through legacy-list, bundling, scheduling, and portal picker searches. Activities
and chat mentions now also find tickets by their previous PSA number, preserving
tenant and existing access scopes. Activities uses the viewer's field policy
when displaying another technician's work. Search permissions use the same
source-field dependency descriptor as REST.

Historical author references are scoped to the migration job with synthetic
identities. A real collaborator with an identical name and organization is never
reused. Retries reuse only the job's historical reference. Excel date cells keep
milliseconds, and ticket/comment writes keep source fractional seconds instead
of rounding through JavaScript Date. Historical bounds, preflight, and retained
history counts preserve PostgreSQL timestamp precision. Apply-time board errors
now use the existing translated messages in the results panel.

Validation: 236 focused tests passed across 24 files, covering source-number
redactions and search, author isolation, comment silence, timestamp precision,
JSON/XLSX conversion, raw-feed upload, board validation, and apply dispatch.
Connector typecheck, translation validation (zero errors or warnings), and
`git diff --check` passed. No full suite or PostgreSQL integration run is claimed.

Actual browser apply remains unverified; this card is not ready. The latest
operator instruction reserves the walkthrough for the pipeline and permits at
most one quick load here. No browser was driven in this round. The pipeline
must complete raw-feed upload, board switching, apply, retained-history/search
and silent-import checks, and an idempotent rerun in the disposable card tenant.

Read-only inspection of the existing mc5 worker log still shows workflow
job-migration_apply-3f341096-bae8-479c-9376-e95b37c83615, Temporal run
cd6fc2dd-1537-4912-b2a7-705266e5f548, failing with "Timed out waiting for the
application server to complete the forwarded job". This is historical evidence,
not a new readiness check or a successful apply. The prior browser check's queued
migration ID is 973450e7-0427-4192-98b6-1d4026620ff0; its current database state
was not queried. Host/pipeline assistance remains necessary to establish mc5
worker readiness and complete apply verification. No shared service was changed.

The earlier public-schema investigation remains documented in the connector and
CLI references: X-API-Key or HTTP Basic, declared page sizes of 10/20/30,
DateTimeOffset history, and no declared request-rate limit. Descriptions are
strings; HTML normalization is based on detection rather than a format guarantee.

A run against a real MSP Manager account is still owed. Public-schema checks
and stub-server tests do not substitute for that run. No customer exports,
credentials, tenant identifiers, or local sample paths are included here.

Out-of-scope follow-ups:

- Map source technicians to Alga users and source queues to boards at preflight.
- Import time entries and attachment bytes into an existing tenant;
  MigrationStager continues to refuse these outside workspace import.
- After merge/deploy, the operator validates a real-account pull and counts
  before customer import and communicates the migration timeline.

No push, merge, production action, agent, container, or database was created.
Temporary test artifacts were removed by test cleanup. Pre-existing untracked
plan directories were preserved.
