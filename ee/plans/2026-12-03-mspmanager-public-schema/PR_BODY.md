MSP Manager exports enter Settings > Migrations as a complete feed set and
continue through board-scoped configuration, preflight, and apply. The existing
implementation preserves ticket dates, comment dates and attribution, and
searchable source ticket numbers across sources through AMP 2.1.

This follow-up completes the public-schema investigation. The public OpenAPI
was downloaded without credentials and confirms X-API-Key header authentication
and HTTP Basic as alternatives. All eight feed GETs declare page sizes of 10,
20 or 30. The CLI now rejects other sizes before network or filesystem I/O,
with regression tests covering invalid values and all supported sizes.

The OData metadata confirms DateTimeOffset ticket/note/response dates and
response UserId, including fields omitted from the OpenAPI response model.
Documentation now distinguishes HTML detection from an API format guarantee:
descriptions are declared as strings only. Neither public schema declares a
request-rate limit. The pull is sequential and stops on non-success responses.

Sources inspected on 2026-12-03:

- [Public OpenAPI](https://api.mspmanager.com/odata/swagger/v1/swagger.json)
- [OData metadata](https://api.mspmanager.com/odata/$metadata)

Validation: 94 distinct focused tests passed: 23 CLI pull tests, 20 connector
and timestamp tests, 49 browser-route/configuration/search UI and action tests,
and two scheduling search tests. CLI typecheck, translation validation (zero
errors or warnings), and git diff checks passed. Pre-existing uncommitted
source-search and timestamp changes were preserved and included in these
checks. No new database integration or full-suite run is claimed.

Actual browser apply remains unverified; this card is not ready. The latest
operator instruction reserves the walkthrough for the pipeline and permits at
most one quick load here. No browser was driven in this round. The pipeline
must complete raw-feed upload, board switching, apply, retained-history/search
and silent-import checks, and an idempotent rerun.

Read-only local inspection found the port-3105 app and mc5 worker connected to
local services. The worker build marker still names
c0c8f01fa417ad90bf68305d9d9d400529368fe9 rather than this branch head. Its log
records workflow job-migration_apply-3f341096-bae8-479c-9376-e95b37c83615,
Temporal run cd6fc2dd-1537-4912-b2a7-705266e5f548, failing with
"Timed out waiting for the application server to complete the forwarded job".
The prior browser check's queued migration ID is
973450e7-0427-4192-98b6-1d4026620ff0; its current database state was not queried.
Both logs show the default Redis prefix and consumer group without an mc5
prefix. This requires isolation verification, but does not prove which
consumer handled the event. Process enumeration was denied by the sandbox
("operation not permitted: ps"). Host assistance is needed to verify/rebuild
the mc5 worker and isolate event delivery before the pipeline retries apply.
No shared service or process was restarted or modified.

A run against a real MSP Manager account is still owed. Public schema checks
and stub-server tests do not substitute for that run. No customer exports,
credentials, tenant identifiers, or local sample paths are included here.

Out-of-scope follow-ups:

- Map source technicians to Alga users and source queues to boards at preflight.
- Import time entries and attachment bytes into an existing tenant;
  MigrationStager continues to refuse these outside workspace import.
- After merge/deploy, the operator validates a real-account pull and counts
  before customer import and communicates the migration timeline.

No push, merge, production action, agent, container or database was created.
Downloaded public schemas and this round's temporary log were removed after
inspection. Existing worktree artifacts were preserved.
