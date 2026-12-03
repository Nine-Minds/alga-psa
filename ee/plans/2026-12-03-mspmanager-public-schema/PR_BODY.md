MSP Manager exports enter Settings > Migrations as a complete feed set and
continue through board-scoped configuration, preflight, and apply. AMP 2.1
carries ticket dates, comment dates and authors, and searchable source ticket
numbers. The generic spreadsheet and AMP upload paths remain available.

Source-number field restrictions now apply before indexed matching, ranking,
counts, typeahead, and response projection. Global/REST/chat search and both
ordinary and bundled ticket-list matches consume the same restricted relation.
Existing index rows are protected without a reindex: the retained origin is
removed from the subtitle and metadata, and the search vector is rebuilt from
the permitted fields. Unrestricted readers retain source-number search. The
earlier guards on legacy lists, activities, bundling, scheduling, mentions and
portal pickers remain in place.

Ordinary contact apply now resolves exported location references and writes
them through the existing tenant/client-checked contact-location model in the
record's transaction. Carried mobile phones become typed contact phone rows;
the primary phone has the required work type, and a mobile-only contact gets
one default number. Missing or cross-client locations fail the record instead
of recording a successful import that silently lost its location. The ledger
continues to skip already applied records; this is not a retroactive rewrite
of contacts imported by an earlier version.

Historical author references are scoped to the migration job with synthetic
identities. A real collaborator with an identical name and organization is never
reused. Retries reuse only the job's historical reference. Excel date cells keep
milliseconds, and ticket/comment writes keep source fractional seconds instead
of rounding through JavaScript Date. Historical bounds, preflight, and retained
history counts preserve PostgreSQL timestamp precision. Apply-time board errors
now use the existing translated messages in the results panel.

Compact REST comment responses recover missing markdown from the stored note
using the established content converter. This preserves imported and legacy
bodies without rewriting customer data. Source-number inserts use PostgreSQL
ON CONFLICT DO NOTHING and return a warning when a concurrent writer claims
the identity; the ticket transaction remains usable. Access-simulation and seat
pickers, plus email-log ticket filtering, now match tenant-scoped, visible
origin numbers only when the viewer's field policy permits them. Unresolved
contact locations carry a structured code and location identifier that the
results panel translates in every supported locale.

Validation for these review fixes: 49 focused unit tests and 14 PostgreSQL
history integration tests passed. Integration exercised the actual imported
comment rows through compact REST responses, a competing origin insert after
the pre-check, persisted timestamps and authors, source-number indexing and
redaction, silent ticket/comment writes, and idempotent reruns. PostgreSQL ran
only in the disposable repro-history-pg-mc5 container with database
amp_history_mc5_test; the container and database were removed. Translation
validation passed with zero errors or warnings, and git diff checks passed.
No full suite or full typecheck was run. Earlier connector, upload and
board-configuration validation remains recorded in the card ledger.

Actual browser apply remains unverified; this card is not ready. The latest
operator instruction reserves the walkthrough for the pipeline and permits at
most one quick load here. No browser was driven in this round. The pipeline
must complete raw-feed upload, board switching, apply, retained-history/search
and silent-import checks, and an idempotent rerun in the disposable card tenant.

The prior mc5 worker log recorded workflow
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

No push, merge, production action, or agent was used. Disposable test resources
and temporary artifacts were removed. Pre-existing untracked plan directories
were preserved.
