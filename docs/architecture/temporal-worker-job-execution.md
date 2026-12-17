# Temporal worker & job execution boundaries

This note explains a constraint that is easy to trip over and the patterns that
work around it: **the Temporal worker runs on plain Node ESM and cannot import
Next.js action graphs or incomplete package builds**. Worker-safe library
entry points can run natively when their dependencies are built and mapped in
the worker. Server-only handlers use the event-bus forwarding boundary.

Related: [package-build-system.md](./package-build-system.md),
[job_scheduler.md](./job_scheduler.md),
[../workflow/worker-service.md](../workflow/worker-service.md).

## Two runtimes, one set of packages

| Runtime | How it loads `@alga-psa/*` | Consequence |
| --- | --- | --- |
| **Next.js server** (`server/`, `ee/server/`) | Transpiles package **source** (`src/*.ts`) on demand | Can import any package, including ones whose `dist` is incomplete |
| **Temporal worker** (`ee/temporal-workflows/`) | Built with `tsc` (no bundler) → plain **Node ESM**, resolves packages from their built `dist` + `exports` map | Can only import packages whose `dist` is valid, self-contained Node ESM |

### Why most vertical packages can't load in the worker

The "runtime code transpiled by Next.js from `src`" packages (see
[package-build-system.md](./package-build-system.md)) are **not Node-ESM-consumable**:

- Their `package.json` `exports` point the `import` condition at **source**
  (`"./src/index.ts"`) — e.g. `@alga-psa/notifications`. Node ESM can't import a
  `.ts` directory barrel.
- Or they build with `tsup` `bundle: false` + named entries, emitting only barrel
  files whose relative re-exports are **extensionless and point at files that
  were never emitted** — e.g. `@alga-psa/billing/dist/actions/index.mjs` does
  `export * from "./billingAndTax"` but `dist/actions/billingAndTax.mjs` does not
  exist. `node import('@alga-psa/billing/actions')` fails with
  `Cannot find module .../dist/actions/billingAndTax`.

These packages are designed for the Next.js transpiler, which handles `.ts`,
directory imports, and extensionless specifiers. The worker has none of that, so
**importing them from worker code (statically or via a literal `await import()`)
breaks the build/runtime.**

> Important: `tsc --noEmit` does **not** catch this — it resolves types from
> source. Only building the worker and *actually importing the bundle* does. That
> is what `scripts/temporal-worker-dist-import-smoke.mjs` exists for; treat it as
> the gate, not the typecheck.

## Package layering for jobs

- **`@alga-psa/jobs` is a horizontal package** (it is *not* in
  `eslint-plugin-custom-rules/no-feature-to-feature-imports.js`'s
  `VERTICAL_PACKAGES`). It is allowed to import vertical packages, so it is the
  correct home for cross-domain **job handlers**.
- **Vertical packages must not import each other**, and they must not import
  `@alga-psa/jobs` (that closes a cycle: `jobs → vertical → jobs`). Job
  infrastructure that vertical packages need lives in horizontal packages:
  - Job status/metadata types → **`@alga-psa/types`** (`JobStatus`, …).
  - Enqueuing a job → the **`enqueueImmediateJob` seam** in `@alga-psa/core`
    (see below), never `JobService` from `@alga-psa/jobs`.

## Crossing the boundary: the three patterns

All three are DI/event seams registered at server startup (`initializeApp.ts` /
`registerAllSubscribers()`), so the worker depends only on Node-ESM-clean
packages (`@alga-psa/db`, `@alga-psa/event-bus`, `@alga-psa/core`).

1. **Job runner accessor** — `registerJobRunnerAccessor` / `getJobRunner`
   (`@alga-psa/jobs/runner`). Shared handlers reach the runner without importing
   the server-bound `JobRunnerFactory`. Server registers the real factory; the
   worker registers a Temporal runner.

2. **Job enqueue accessor** — `registerJobEnqueuer` / `enqueueImmediateJob`
   (`@alga-psa/core`). Lets vertical packages (billing, client-portal) schedule
   jobs without importing `@alga-psa/jobs`. The server registers a
   `JobService`-backed implementation.

3. **Event-driven server-side execution** — when a job handler needs
   vertical-package code (so it cannot run in the worker), the worker **emits a
   domain event** and a **server subscriber** does the work:
   - **Maintenance jobs**: the Temporal schedule's activity publishes
     `MAINTENANCE_JOB_REQUESTED { jobName }`; `maintenanceJobSubscriber` runs
     `runMaintenanceJob(jobName)` server-side, which fans out across tenants.
     The worker never imports `@alga-psa/jobs/fanout` (which would pull the whole
     domain graph).
   - **Notifications from worker handlers**: handlers that ran in the worker
     (e.g. `autoCloseTicketsHandler`, `expiringCreditsNotificationHandler`)
     publish a domain event (`TICKET_AUTO_CLOSE_WARNING`, `CREDIT_EXPIRING`)
     instead of calling `getEmailNotificationService()`; a server subscriber
     resolves recipients and sends. This mirrors how workflows already trigger
     notifications via the event bus.

## Adding a new scheduled/maintenance job

1. Put the handler in `@alga-psa/jobs` (or a horizontal package). If its graph
   reaches server actions or server-only services, use pattern 3 or extract
   worker-safe library entry points first. AMP apply uses this extraction for
   asset creation and explicit worker mappings for assets, billing and clients.
2. If it only needs Node-ESM-clean packages (`@alga-psa/db`, `event-bus`,
   `core`, `types`), it may run in the worker directly.
3. Verify with the smoke test, not just `tsc`:
   `node scripts/temporal-worker-dist-import-smoke.mjs`.

**Never reach into `server/src` for it.** The worker tsconfig maps `@/*`,
`@ee/*` and `@enterprise/*` to `../server/src/*`, so importing a handler from
there type-checks and builds — and compiles the Next.js server tree into the
worker's dist. `migration_prepare` shipped that way for one review round
(`dist/server/src/lib/jobs/handlers/migrationPrepareHandler.js`) before moving to
`@alga-psa/jobs/handlers/migrationPrepareHandler` with the helpers it needs under
`@alga-psa/jobs/lib/migrations/`. The guard is
`server/src/test/unit/packaging/eePackagesRelocationAudit.contract.test.ts`
("keeps the Temporal worker free of OSS server-code imports").

## A native job that touches tenant files needs storage env

Moving a job into the worker moves **its environment**, not just its code. The
worker is a separate deployment with its own env block, and
`@alga-psa/storage` resolves its provider from that block alone
(`packages/storage/src/config/storage.ts`):

- `STORAGE_DEFAULT_PROVIDER` — **`local` when unset**, with
  `STORAGE_LOCAL_BASE_PATH` (default `<cwd>/tmp/storage`) as its root.
- `s3` additionally requires `EDITION=enterprise` (or
  `NEXT_PUBLIC_EDITION=enterprise`) or `StorageProviderFactory` throws, plus
  `STORAGE_S3_REGION/BUCKET/ENDPOINT/ACCESS_KEY/SECRET_KEY`.

A worker that has the database but not these reads an empty directory inside its
own container: every file the web pods stored is "not found", which looks like a
deleted upload rather than a misconfiguration. `migration_prepare` (the first
native job to read and write tenant files) therefore names the store it looked in
on every storage failure (`@alga-psa/jobs/lib/migrations/storageTarget`), and
`initializeJobHandlersForWorker` warns at boot when the provider was never set.
The failure a tenant reads carries the provider alone (`describeStorageTarget`
→ `provider=s3`), because `migration_jobs.error` is rendered verbatim in the job
detail; the path or bucket behind it (`storageTargetDetails`) goes to this host's
log, which is where you are looking anyway.

**Operator step when deploying a worker that runs such a job** — the values files
live outside this repository (`nm-kube-config/temporal-worker`), so the image
build does not carry them:

| Deployment | What the worker needs |
| --- | --- |
| Hosted (S3/MinIO) | `STORAGE_DEFAULT_PROVIDER=s3` **and** `EDITION=enterprise`, alongside the `STORAGE_S3_*` values the server chart already sets (`alga-psa` chart: `config.storage.default_provider: s3`) |
| Self-hosted compose | nothing — `docker-compose.ee.yaml` sets `EDITION`, `STORAGE_DEFAULT_PROVIDER`, `STORAGE_LOCAL_BASE_PATH` and mounts the shared `files_data` volume on `temporal-worker` |
| Self-hosted Kubernetes | the same storage env and (for `local`) the same `ReadWriteMany` files volume the server mounts |

## A native job with a memory ceiling needs a concurrency bound

`maxConcurrentActivityTaskExecutions` (`MAX_CONCURRENT_ACTIVITIES`, 10 by
default) is a worker-wide limit, not a per-activity one, so a job that holds
hundreds of megabytes multiplies by ten on a pod limited to 2 CPU and 2 GiB.
`migration_prepare` is the first such job: its conversion thread may hold
`CONVERSION_WORKER_MEMORY_LIMIT_MB` (768 MB), and three concurrent imports would
OOM-kill the worker and every unrelated job on it.

The bound lives with the job, not in the worker config, so Community Edition's
pg-boss host gets it too: `@alga-psa/jobs/lib/migrations/conversionSlots` allows
one conversion per process (`MIGRATION_CONVERSION_CONCURRENCY` raises it on a
host with the memory for it) and a busy host reschedules the job for five
minutes later instead of waiting — waiting inside the activity would occupy one
of those ten slots for as long as the conversion takes.

## Build gotchas seen here

- **`cron-parser@4` is CJS with no statically-detectable named exports.** A
  `import { parseExpression } from 'cron-parser'` works under the Next.js bundler
  but fails as a built ESM bundle (the worker). Use
  `import cronParser from 'cron-parser'; const { parseExpression } = cronParser;`.
- **`tsup` only emits the files listed in `entry`.** If a package declares an
  `exports` subpath, that subpath's file must be a `tsup` entry or the dist won't
  exist (e.g. `@alga-psa/jobs` must list `src/lib/jobs/jobHandlerRegistry.ts` and
  `src/lib/jobs/runners/*.ts`).
- The smoke script builds **every** workspace package before importing the worker
  (some are empty stubs whose build fails harmlessly and is skipped); the worker
  *import* is the real gate.

### Streaming AMP conversion

`migration_prepare` converts CSV through fixed-size parser chunks and 500-row
SQLite batches, then validates using disk-backed identity lookups and streaming
content hashes. The conversion thread retains its 768 MiB resource limit; the
former 64 MiB source-selection cap is removed. JSON/XLSX remain whole-file.
Large JSON/XLSX sources can therefore fit the storage upload policy yet fail
conversion with `memory_limit`; the raised limits and bounded-memory evidence
apply to CSV. The separate price-book inspection/import request routes retain
their own 64 MiB source limit (`MAX_PRICE_BOOK_UPLOAD_BYTES`), including a
streamed byte meter, because they still parse XLSX in the web process. This
request limit does not constrain stored AMP packages or background CSV sources.
The `convert-stream` benchmark measures this production connector path.
CSV parser diagnostics retain whole-input record positions across chunks,
including blank records. Validation uses indexed attachment-owner counts and a
batched disk dependency queue, so workspace files and reply graphs do not add
full-table scans per record.

Validation retains at most 500 diagnostic details and reports the full number
of findings in `diagnosticCount`. CLI summaries and benchmark output use that
total; the sample length is not the total number of findings.

The conversion thread loads the migration packages as TypeScript sources using
Node's strip-only loader, even when the host uses compiled handlers. Keep this
source graph free of syntax requiring transformation, such as constructor
parameter properties. The SDK record-ordering test exercises the production
source loader in plain Node; a worker build alone cannot check this path.

AMP imports allow 5,000,000 rows per entity and 20,000,000 per package; workspace
export remains capped at 500,000 per entity. Storage policy bounds uploaded
sources and stored packages (500 MiB by default), inside the unchanged 1 GiB
format ceiling. Larger row limits do not authorize larger storage uploads.
Preflight's carried-date checks read tickets/comments in 500-row keyset pages,
resolve only the current comment page's parent tickets, and retain bounded
warning samples. Raising import limits therefore does not raise the number of
staged payloads held by a preflight request.

### Native AMP staging

`migration_prepare` now converts, validates and stages in the Temporal worker
in EE, and in the pg-boss host in CE. `MigrationStager` and its shared types live
in `@alga-psa/jobs/lib/migrations`; server paths are compatibility barrels.
There is no `migration_stage` job or forwarded validation payload. Prepare uses
the validated local file and stamps both converting and inspecting states;
retries may reclaim stale inspection and restage under the staging lock.

Deployment caveat: drain phase 1 preparations before removing the old staging
handler. An existing `inspecting` job with only a queued `migration_stage`
delivery has no handler after upgrade. If no prepare retry exists, the retention
sweep marks it `failed` / `preparation_abandoned` after the stale window; the
operator must re-upload it because there is no prepare requeue action.

For a worktree worker started at the repository root, set
`STORAGE_LOCAL_BASE_PATH=<worktree>/server/tmp/storage` so it uses the store the
server writes. Hosted storage values remain an operator deployment action.

### Native AMP apply

`migration_apply` is self-tenanted and native in EE. Its handler and apply graph
live under `@alga-psa/jobs/handlers/migrationApplyHandler` and
`@alga-psa/jobs/lib/migrations/apply`; the server re-exports these for CE and UI
callers. Neither `migration_apply` nor the removed `migration_stage` is in the
forwarded-handler set. Remaining forwarding covers RMM/Huntress, accounting,
Hudu, Teams/telephony/3CX, invoice delivery, document previews, scheduled comment
publication/recovery and quote finalization/notifications.

The activity heartbeats every 30 seconds, has a two-minute heartbeat timeout,
four hours per attempt and three attempts. Its Temporal-only
`workflowExecutionTimeoutMs` budget is 13 hours; the shared `timeoutMs` stays
at one hour so Community pg-boss expiry is unchanged.
Activity cancellation or a lost database session interrupts the dedicated lock
session, leaving the migration applying for retry. Each committed target write
and identity ledger entry shares a transaction; redelivery skips those records.
Terminal errors are recorded by the handler and do not receive interruption
retries. Exhausted workflows still reach `reconcileMigrationRunnerFailure`.
User cancellation remains the persisted `cancel_requested_at` batch checkpoint.
Self-referencing entities (including comment replies) are ordered through a
disk-backed dependency queue built from 500-row pages; apply fetches at most
25 payloads at a time. Cancellation is checked during graph construction too.
Deferred references, attachment ownership and content finalization also use
25-row pages. The reference cache retains at most 1,000 lookups; evicted entries
resolve through the durable ledger again. Scratch ordering data is removed when
the iterator finishes or is interrupted, with the existing temporary-directory
sweep covering process death.
CE invokes the same handler without activity cancellation options under pg-boss.

Reconciliation and enrichment also live in `@alga-psa/jobs/lib/migrations`,
with server re-export barrels. Preflight reads staged payloads and ledger hits
in 500-row pages, persists planned outcomes in batches, and aggregates plan
counts in SQL. A second paged pass computes enrichment after reference targets
are known. Tenant matching indexes and compact target/tag metadata remain in
memory; complete staged payloads and field differences do not. Apply passes
persisted match targets, conflict resolutions and importer-wins fields to the
same domain appliers in both runtimes, while preserving ledger retry checks.

Native apply needs `DB_HOST_ADMIN` and `DB_PORT_ADMIN` for the direct lock
endpoint, using application credentials. The worker chart exposes these as
`db.adminHost` and `db.adminPort`. Both must be explicitly configured; unset
values omit the variables and apply fails with `MIGRATION_DIRECT_DATABASE_REQUIRED`.
There is no fallback to the potentially transaction-pooled application endpoint.
The single-node appliance uses `db.msp.svc.cluster.local:5432`, matching
alga-core, while its ordinary application connection stays on PgBouncer.
Its `app_user_pgbouncer` role is a PostgreSQL login created by
`server/setup/create_database.js` using `DB_PASSWORD_PGBOUNCER`; the worker uses
that same secret for its application and lock connections.

**Before releasing native apply**, set `DB_HOST_ADMIN` and `DB_PORT_ADMIN`
as environment entries under `extraEnv` in
`nm-kube-config/temporal-worker/hosted.values.yaml`. One hosted deploy workflow
uses the chart in `nm-kube-config`, which ignores `db.adminHost` and
`db.adminPort`; those keys alone do not configure every hosted deployment.
For hosted StackGres, port **5432 is PgBouncer in transaction mode** and
**5433 is direct PostgreSQL**. Use the direct service host with port 5433 and
the worker's application credentials. **Deploy the worker before the web app.**
Without both direct endpoint variables every hosted import fails at Apply.
These external values, hosted storage/edition settings and worker ephemeral
disk headroom remain operator deployment actions.
Drain in-flight phase 1 preparations before upgrading, as described above.
Native migration activity logs include handler, stack, task queue, namespace
and attempt so a provisioned slot can establish where execution happened.

### CSV imports (`csv-import`)

The Clients and Contacts import dialogs run as one job, `csv-import`, native in the Temporal worker in Enterprise
and under pg-boss in Community. Nothing is forwarded, and the job needs no file storage: the rows are in
PostgreSQL.

| Part | Where |
| --- | --- |
| Tables | `csv_import_runs` (one per import) and `csv_import_rows` (one per CSV line) |
| Upload, start, lease, progress, cancel, recovery, retention | `shared/lib/csvImport/runStore.ts` |
| Handler | `packages/jobs/src/lib/handlers/csvImportHandler.ts` |
| What a row does | `packages/clients/src/lib/csvImport/` |
| Server actions | `packages/clients/src/actions/csvImportActions.ts` |

**Once only.** Each row has its own short transaction, which also stores the row's outcome. A retry starts at the
first row without one. Events go out after the commit, so a crash in that moment can lose one row's events but
never sends them twice.

**One worker per run.** A worker holds a run through a 90-second lease and renews it with every batch and every
30 seconds. A second delivery watches the lease: if it is renewed, the holder is alive and the delivery ends; if
it runs out, the delivery takes the run over. Temporal's retry can arrive before a dead worker's lease has run
out, so a delivery must never simply leave when it finds one.

**One import per process.** A busy process hands the run back for two minutes later, like `migration_prepare`.
Community shares the web process, so a batch is 50 rows and the event loop gets a turn after each.

**Lost runs.** A run that was never enqueued, sat in the queue for ten minutes, or lost its worker is enqueued
again by the hourly `csv-import-maintenance` job, two minutes after a server start, and whenever its requester
looks at it. A run that loses its worker five times without finishing another row fails as `interrupted`.

**Permissions.** The handler loads the requester again for every batch and checks access to each record in the
row's own transaction: the client, the contact, its locations, tags and billing settings. A refused row gets
the same answer whether the record is hidden or does not exist.

**Limits and retention.** 100,000 rows per file and 64 KB per row. The text of a row is dropped once it is
imported. Rows are deleted 7 days after the run ends, unfinished uploads after 24 hours and run summaries after
90 days.

**Deploy the worker before the web app.** An older worker has no `csv-import` handler and fails those jobs. The
runs themselves stay in the database and are recovered once a worker has the handler.

To add an importer, implement `CsvRowImporter`, register it in the handler's `IMPORTERS` and in the entity map of
the server actions. `ee/docs/plans/2026-12-17-background-imports-exports/TRACKING.md` lists what is still to move.
