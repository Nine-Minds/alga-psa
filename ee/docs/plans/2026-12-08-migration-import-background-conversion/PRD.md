# PRD — Migration import off the web process

- Slug: `migration-import-background-conversion`
- Date: `2026-12-08`
- Status: Draft (decisions recorded 2026-12-08; see Open Questions for what remains)

## Summary

Move every heavy step of a migration import out of the web server process. The
browser uploads source files to object storage in chunks, and a background job
converts, validates and stages them. The web process only creates sessions,
records job rows and reports status.

## Problem

Uploading a source export (ConnectWise PSA CSVs, MSP Manager feeds, a generic
spreadsheet, or a prebuilt `.amp` package) sends the whole payload in one request
to `/api/migrations/spreadsheet` or `/api/migrations/upload`. The route then
parses, converts, validates and stages the data inside the request.

Conversion is synchronous end to end: each CSV is read whole into a string,
parsed in one call, held as row objects (copied again for duplicated columns),
written through the synchronous `node:sqlite` driver, and validated with a full
synchronous scan. While that runs, the pod's event loop is blocked.

On 2026-12-08 a 57 MB six-file ConnectWise set (about 70,000 rows) blocked a
production web pod for roughly two minutes. The pod stopped answering health
checks, was killed by its liveness probe (exit 137), and the upload returned a
503 after 136 seconds. Other users on that pod saw hangs and errors until it
restarted. Nothing was imported.

Three further defects surfaced on the same path:

1. **Disagreeing size limits.** The dialog allows 1 GB, the routes 250 MB, and
   the request proxy truncates bodies at 100 MB. An oversized upload is reported
   as an unreadable spreadsheet or as an upload that "did not complete".
2. **Lost diagnostics.** When a connector's output fails AMP validation (for
   example over 500,000 rows of one entity), the route returns a generic failure
   and discards the validator's findings.
3. **Unbounded memory.** Conversion memory grows with input size, in the web
   process.

## Goals

1. No migration upload, conversion, validation or staging step can block a web
   pod's event loop or grow its memory with input size.
2. Source files travel to object storage through the existing chunked
   upload-session mechanism, so the request-proxy cap no longer applies.
3. Conversion, validation and staging run as one background job scheduled
   through the job-runner abstraction (Temporal in Enterprise, pg-boss in
   Community).
4. CPU-bound conversion runs off the main thread of whichever process hosts the
   job, with a memory ceiling, so a too-large input fails cleanly.
5. Conversion streams its input and output, so memory stays bounded as files
   grow and large exports actually import rather than hit the ceiling.
6. Apply runs natively in the Temporal worker in Enterprise instead of being
   forwarded to a web pod.
7. One upload limit, taken from the storage upload policy, shown in the dialog
   and enforced before upload.
8. The AMP row limits are raised so large sources import as one package. File
   and package size stay at the storage upload limit (500 MiB) for now.
9. Staging runs in the Temporal worker in Enterprise (phase 2).
10. Size and memory thresholds are measured locally with a repeatable benchmark
   rather than guessed.
11. The operator sees progress and, on failure, the specific reason: size, row
   limit, validator findings, or memory ceiling.

## Non-goals

- Changing the AMP format, connector column mappings, or entity coverage.
- Changing what Apply does. Its batching, ledger and silent-import behaviour
  stay as they are; only where it executes changes.
- Direct browser-to-bucket presigned uploads. The chunked session API already
  meets the need and keeps authorization in the application.

## Users and Primary Flows

**Operator importing from a source system** (Settings > Imports & Exports >
Migrations):

1. Chooses the source and selects the files.
2. The dialog checks the selection against the upload limit and uploads each
   file in chunks, showing progress. A dropped connection resumes.
3. On completion the dialog creates a migration job and closes to the job list.
4. The job shows "Converting", then "Inspecting", then lands on Configure
   (staged) or Rejected with the findings listed.
5. Configure, Preflight and Apply continue as today.

**Operator uploading a prebuilt `.amp` package:** same flow without conversion;
validation and staging still run in the job.

## UX / UI Notes

- Upload progress per file and overall, with cancel.
- The dialog no longer waits for conversion. It closes once the job row exists.
- The job list and detail show the new states and refresh while a job is
  converting or inspecting.
- A failed conversion shows the same findings list used for rejected packages
  today, on the job detail rather than only in the dialog.
- The file hint shows the real limit from the upload policy.
- All new copy goes through `msp/settings` translations.

## Requirements

### Functional Requirements

**Upload**

- FR1. Upload sessions carry an explicit purpose. Document upload code passes
  `document` itself rather than relying on the column default. A
  `migration-source` session is authorized by `import_export:manage` and
  completes into a system-artifact file with no document record.
- FR2. Migration sources accept CSV, XLSX, OData JSON and `.amp`, independent of
  the tenant's document type allowlist.
- FR3. The dialog uploads each selected file through the upload-session client
  and collects the resulting file ids.
- FR4. The dialog enforces the upload policy's maximum file size before starting.

**Job creation**

- FR5. A single endpoint creates a migration job from uploaded file ids plus the
  source type, source account key and (for a generic spreadsheet) entity type. It
  validates the file set (known names, no duplicates, none missing) using the
  existing rules and returns immediately.
- FR6. The endpoint verifies each file id belongs to the caller's tenant and was
  uploaded for migration.
- FR7. The body-carrying modes of `/api/migrations/spreadsheet` and
  `/api/migrations/upload` are removed once the dialog no longer uses them.

**Background preparation**

- FR8. A `migration_prepare` job is scheduled through the job runner when the
  migration job is created.
- FR9. The job downloads the source files from storage to local temporary
  storage, converts them (when the source is not already `.amp`), validates the
  package, stores the package as the job's source artifact, and stages it.
- FR9a. Staging runs on the server as batched writes and trusts the job's
  validation result, bound to the package checksum, instead of validating again.
- FR10. Conversion and validation run in a worker thread with a configured memory
  ceiling. Exceeding it fails the job with a distinct reason.
- FR11. Job state moves through `uploaded` → `converting` → `inspecting` →
  `needs_configuration` or `rejected`, or to `failed` with a reason code.
- FR12. Validator findings from a failed conversion are persisted on the job and
  shown to the operator, bounded in count.
- FR13. The job is safe to retry: a retry of a job that already staged does
  nothing, and a retry after a crash restarts from the stored source files.
- FR14. Temporary files are removed on success and failure. Source files follow
  the existing retention defaults.

**Execution host**

- FR15. In Enterprise the job's conversion and validation run natively in the
  Temporal worker, not forwarded to a web pod.
- FR16. In Community the job runs in the pg-boss worker; the worker thread keeps
  the host process responsive.

**Streaming conversion**

- FR17. CSV input is parsed as a stream; no source file is held whole in memory.
- FR18. Rows are written to the package incrementally. Cross-file references
  are resolved from source-id maps, not from retained row objects.
- FR19. Conversion output for a given input is identical to the current
  converter's output (same records, identities and diagnostics).

**Apply in the Temporal worker**

- FR20. The apply code path has no dependency the worker cannot load. The one
  server-action import (`@alga-psa/assets/actions`) is replaced by a library
  function, and the packages it needs are available to the worker.
- FR21. In Enterprise `migration_apply` runs natively in the Temporal worker as
  a heartbeating activity and is removed from the forwarded-job set.
- FR22. A long apply continues across activity retries through the existing
  ledger, with no fixed wait on a web pod.
- FR23. Community keeps Apply in the pg-boss worker, unchanged.

**Raised limits**

- FR25. `AMP_LIMITS` rises to 5,000,000 rows per entity and 20,000,000 rows per
  package (proposed values; confirmed or adjusted by the benchmark in FR29).
  They remain ceilings on untrusted input, not removed. The format's 1 GiB
  package size limit is unchanged.
- FR26. The 250 MB route cap is removed. A stored package is bounded by the
  storage upload limit.
- FR27. Each uploaded source file and the stored package are limited by the
  existing storage upload limit (500 MiB by default), the same one documents
  use. No separate ceiling is introduced for now. A package that converts to
  more than that fails the job with the size reason.
  **Amended (fifth review round):** while C08 is deferred, a selection that has
  to be *converted* is additionally bounded by the measured conversion ceiling
  (`MAX_CONVERTIBLE_SOURCE_BYTES`, 64 MiB) and refused before it is uploaded,
  because the storage limit promises an import that cannot finish. A prebuilt
  `.amp` package is unaffected. C08 removes the extra bound.
- FR28. Workspace export, which loads up to the per-entity limit into memory,
  keeps its current bound (or streams) so raising the import limit does not
  raise export memory in the web process.
- The format reference (`docs/reference/amp/security.md`) is updated with the
  new row limits.

**Measured thresholds**

- FR29. A benchmark script generates synthetic source sets of chosen row counts
  and reports wall time, event-loop delay and peak memory for: the current
  in-request conversion, worker-thread conversion, streaming conversion,
  validation and staging.
- FR30. The benchmark runs locally in the Temporal worker image under the
  production worker's CPU and memory limits (2 CPU, 2 GiB), so results transfer.
- FR31. The stopgap size, the worker-thread memory ceiling and the raised limits
  are set from recorded results with a stated safety margin; results and the
  command to reproduce them live in the scratchpad.

**Staging in the Temporal worker (phase 2)**

- FR32. `MigrationStager` and its helpers are loadable by the worker.
- FR33. In Enterprise the prepare job stages natively in the worker; the
  forwarded staging step and the validation hand-off (FR9a) are removed.
- FR34. Community stages in the pg-boss worker, unchanged in behaviour.

**Stopgap (first step of this plan's implementation)**

- FR24. Until background conversion is in place, the in-request conversion path
  refuses inputs above a small measured size with a clear message, so it cannot
  stall a pod. It is removed with the body-carrying routes (FR7).

Size and validation error reporting shipped separately in PR #4680.

### Non-functional Requirements

- NFR1. A web pod's event loop is never blocked for more than a health-check
  interval by any migration request.
- NFR2. Web-pod memory use for a migration is independent of input size.
- NFR3. A conversion that exceeds its memory ceiling or time budget fails the
  migration job only; the host process keeps running.
- NFR4. Multi-tenant rules hold: every new query filters on `tenant`, and file
  ids are checked against the caller's tenant.

## Data / API / Integrations

- `document_upload_sessions`: add a `purpose` column. Existing rows backfill to
  `document`; document upload code sets `document` explicitly on create.
  Completion branches on it.
- `migration_jobs`: new states `converting` and `failed`; columns for source
  file ids, source type, source account key, entity type, failure code and
  bounded failure diagnostics.
- New job type `migration_prepare` registered with the job-runner registry and,
  for Enterprise, as a native Temporal activity.
- Connector packages (`migration-connectors`, `migration-sdk`, `migration-spec`)
  are pure and loadable outside the server. They use `node:sqlite`; the
  production Temporal worker runs Node 22.23 and provides it. The worker does
  not depend on these packages yet; they must be added.
- `MigrationStager` stays on the server for this plan (FR9a).
- Apply imports `@alga-psa/assets`, `@alga-psa/inventory`, `@alga-psa/clients`
  and `@alga-psa/storage` in addition to packages the worker already has. Only
  `@alga-psa/assets/actions` is a server-action entry point.

## Security / Permissions

- Creating a migration upload session, and creating the job, require
  `import_export:manage`.
- A session row remains the capability for its chunks, scoped to tenant and
  uploader, as for documents.
- Uploaded file names never become paths; the existing known-filename rules
  apply at job creation.
- Diagnostics may embed source values; they stay tenant-scoped on the job row.

## Observability

Job state transitions and failure codes are logged with tenant and job id by the
job handler. No new metrics are in scope.

## Rollout / Migration

**Phase 1 — off the web process**

1. Benchmark script and first measurements (FR29–FR31).
2. Stopgap cap on in-request conversion (FR24), sized from the measurements.
3. Background job with worker thread, fed by the current upload route for small
   inputs, to prove the job and state machine. Staging stays on the server.
4. Chunked upload from the dialog and the job-creation endpoint; remove the
   body-carrying routes and the stopgap.
5. Native conversion in the Temporal worker for Enterprise.
6. Streaming conversion.
7. Raised limits (after streaming, so the larger inputs are actually workable).

**Phase 2 — the rest into the Temporal worker**

8. Migration server code (stager, appliers, helpers) made worker-loadable.
9. Native staging in the worker.
10. Native Apply in the worker.

Schema changes are additive. Existing jobs keep their states.

**Operator step, once, with step 5.** Step 5 makes the Temporal worker a reader
and writer of tenant files, and `@alga-psa/storage` picks its provider from the
worker's own environment. The hosted worker's values live outside this
repository (`nm-kube-config/temporal-worker`) and set `STORAGE_S3_*` but no
`STORAGE_DEFAULT_PROVIDER` and no `EDITION`, so without this step the provider
falls back to `local`, the worker reads an empty directory of its own container
and every Enterprise import ends `failed` / `source_missing`:

- `STORAGE_DEFAULT_PROVIDER=s3` **and** `EDITION=enterprise` on the
  `temporal-worker` deployment, alongside the `STORAGE_S3_*` values it already
  has (the `alga-psa` chart sets `config.storage.default_provider: s3` for the
  web pods).
- Self-hosted compose needs nothing: `docker-compose.ee.yaml` carries the
  provider, the base path and the shared `files_data` volume.
- Diagnosing it afterwards: a storage failure in prepare names the store the
  host looked in, and the worker warns at boot when no provider was set. See
  `docs/architecture/temporal-worker-job-execution.md`.

## Commit Groups

Implementation lands as one commit per group, in this order. Each feature and
test carries its group in `commitGroup`; a group's tests ship in the same commit
as its features. Follow-up fixes are folded into the group's commit before the
branch is pushed for review rather than added as extra commits.

| Group | Commit | Features | Tests |
| --- | --- | --- | --- |
| C01 | Benchmark script and recorded thresholds | 5 | 1 |
| C02 | Stopgap cap on in-request conversion | 1 | 1 |
| C03 | Upload session purpose and migration-source sessions | 6 | 2 |
| C04 | Job-creation endpoint and migration job source metadata | 4 | 1 |
| C05 | migration_prepare job: worker-thread conversion, state machine, server staging hand-off | 15 | 7 |
| C06 | Dialog chunked upload, job states in the UI, removal of body-carrying routes | 8 | 1 |
| C07 | Native conversion in the Temporal worker | 3 | 1 |
| C08 | Streaming conversion | 5 | 2 |
| C09 | Raised row limits and removal of the route package cap | 4 | 3 |
| C10 | Phase 2: migration code worker-loadable and native staging | 6 | 1 |
| C11 | Phase 2: native Apply in the Temporal worker | 5 | 1 |

Groups C01–C09 are phase 1; C10 and C11 are phase 2.

## Decisions (2026-12-08)

1. Staging stays on the server and trusts the job's validation result.
2. The production Temporal worker is built from `ee/temporal-workflows/Dockerfile`
   (Node 22) and runs Node 22.23 with `node:sqlite` available. No runtime change
   is needed. `Dockerfile.production` (Node 20) is not referenced by any build.
3. Streaming conversion is in scope.
4. The stopgap cap ships as the first step of this plan, not with PR #4680.
5. Apply moves into the Temporal worker in Enterprise (phase 2).
6. `document_upload_sessions` gets a `purpose` column, and document upload code
   sets `document` explicitly.
7. Row limits are raised. File and package size stay at the 500 MiB storage
   upload limit for now; a larger ceiling is a later decision.
8. Thresholds are measured locally with a benchmark that is part of the plan.
9. Staging also moves into the Temporal worker, as phase 2 alongside Apply.
   Until then decision 1 applies.

## Open Questions

1. **Final row limit values.** 5,000,000 and 20,000,000 rows are proposals. The
   benchmark decides whether the worker (2 CPU, 2 GiB) and the staging tables
   handle them within a 500 MiB file; staged rows live in the application
   database until the job is cleaned up.
2. **Worker temporary disk.** Source files and the package are written to the
   worker's ephemeral disk. At 500 MiB per file a six-file set plus its package
   can still reach a few gigabytes; the node disk observed was 85% full.
3. **Concurrency.** ~~How many prepare jobs may run at once per worker, given the
   memory ceiling and two worker replicas.~~ **Answered (fifth review round):**
   one per process, in `@alga-psa/jobs/lib/migrations/conversionSlots`
   (`MIGRATION_CONVERSION_CONCURRENCY` raises it on a host with the memory).
   Two 768 MB ceilings do not fit in the worker's 2 GiB, and
   `maxConcurrentActivityTaskExecutions` is worker-wide, so a host with no free
   slot reschedules the job instead of waiting in its activity.

## Acceptance Criteria (Definition of Done)

- Uploading the six-file ConnectWise set that caused the incident completes
  without any web pod missing a health check, and the job reaches Configure or
  Rejected with findings.
- An input that exceeds the memory ceiling fails its migration job with a clear
  reason while the host process keeps serving.
- A selection over the upload limit is refused in the dialog with the limit
  shown, before any bytes are sent.
- A set exceeding an AMP row limit ends as Rejected with the validator's finding
  visible to the operator.
- No request to a migration endpoint carries source file bytes in a single body.
- Community Edition completes the same flow through pg-boss.
- Converting a multi-hundred-megabyte export keeps worker memory within the
  configured ceiling.
- In Enterprise an apply that runs longer than an hour completes without any
  web pod executing it.
- A source with more than 500,000 rows of one entity imports as one package.
- In Enterprise no web pod runs conversion, validation, staging or apply.
- The scratchpad records benchmark results that justify each threshold.
