# Scratchpad — Migration import off the web process

## Incident (2026-12-08)

- 57 MB six-file ConnectWise set (~21k tickets, ~46k notes) posted to
  `/api/migrations/spreadsheet` on a production web pod.
- Proxy log: `POST /api/migrations/spreadsheet 503 UC upstream_reset_before_response_started`,
  58.7 MB received, 135.9 s.
- Pod events: `Liveness probe failed ... context deadline exceeded` then
  `Container failed liveness probe, will be restarted`; last state exit 137.
- Probe: period 30 s, timeout 10 s, failure threshold 3. The app logged nothing
  for ~2 minutes before the kill, i.e. the event loop was blocked.
- Earlier 280 MB attempt only logged `Request body exceeded 100MB for
  /api/migrations/spreadsheet` and was rejected by the declared-size check
  before conversion.
- Web pod logs rotate within minutes at production volume; use Loki for
  anything older.

## Why it blocks

- `packages/migration-connectors/src/csv/parse.ts`: `readFile(path, 'utf8')`
  then one `Papa.parse` call over the whole string.
- `connectwise/index.ts` `withDuplicatedColumns` copies every row.
- `csv/convert.ts` `runConversion`: builds all entity rows in memory, writes via
  `AmpPackageBuilder`, then `validateAmpPackage` scans the file.
- `packages/migration-sdk/src/sqlite.ts`: `node:sqlite` `DatabaseSync`.
- `server/src/lib/migrations/MigrationStager.ts` `stage`: validates again
  (sync), then reads 500-row batches with async inserts between them.

## Limits found

- Dialog: `MAX_MIGRATION_PACKAGE_BYTES` = `AMP_LIMITS.packageBytes` = 1 GB.
- Routes: `AMP_MAX_PACKAGE_BYTES` = 250 MB (body and converted package).
- Proxy: `proxyClientMaxBodySize: '100mb'` in `server/next.config.mjs`; comment
  says not to raise it, chunked session API is the route for larger files.
  Mirrored as `NEXT_PROXY_MAX_BODY_BYTES` in `packages/storage/src/ingest/bufferedCap.ts`.
- `AMP_LIMITS`: 500,000 rows per entity, 2,000,000 per package, 64 KiB text.
- `AMP_RETENTION`: abandoned package 24 h, source package 30 d, report 90 d.

## Existing pieces to reuse

- Chunked uploads: `packages/documents/src/lib/uploadSessionClient.ts` (browser),
  `documentUploadSessions.ts` (server), routes under
  `server/src/app/api/documents/uploads`. Completion currently always creates a
  document and runs document authorization.
- `StorageService.uploadStream(..., { origin: 'system-artifact' })` already
  stores AMP packages outside the document type allowlist.
- Job scheduling: `getJobRunner()` / `initializeJobRunner()`; `migration_apply`
  is registered in `server/src/lib/jobs/registerAllHandlers.ts` and, for
  Temporal, forwarded to the server in
  `ee/temporal-workflows/src/activities/job-activities.ts`
  (`registerForwardedJobHandler(MIGRATION_APPLY_JOB, { strict: true })`,
  `SERVER_JOB_EXECUTION_TIMEOUT_MS` = 9 min).
- Apply is already batched (25 per transaction), resumable through the ledger.

## Decisions

- Conversion runs in a worker thread regardless of job runner. Reason: pg-boss
  handlers run in the server process, and a blocked Temporal worker cannot
  heartbeat; the thread makes the job safe in any host.
- Enterprise target is native execution in the Temporal worker so conversion
  memory leaves the web pods entirely.
- No dynamic imports for the new code paths.
- Stopgap cap is the first implementation step of this plan.
- Staging stays on the server; it trusts the job's validation result bound to
  the package checksum.
- Streaming conversion is in scope; output must match the current converter.
- Apply moves into the Temporal worker in Enterprise.
- `document_upload_sessions.purpose`; document code passes `document` explicitly.
- Row limits are raised (proposed 5M rows per entity, 20M per package) after
  streaming lands. File and package size stay at the 500 MiB storage upload
  limit for now; no separate ceiling for migration files.
- Thresholds come from a local benchmark that is part of the plan.
- Staging moves into the worker too, as phase 2 with Apply.
- Work lands as 11 commit groups (see PRD "Commit Groups"; `commitGroup` on each
  feature and test), not one commit per feature.

## Shipped separately (PR #4680, `fix/migration-upload-limits`)

- `MAX_MIGRATION_UPLOAD_BYTES` (= proxy cap) shared by dialog and both routes.
- Spreadsheet route returns `AMP_LIMIT_EXCEEDED` for oversize.
- `AmpConnectorValidationError` carries validator diagnostics; route returns
  `AMP_PACKAGE_REJECTED` with up to 200 findings; dialog lists them.
- Locale keys `errors.tooLarge` (states the limit) and `errors.packageRejected`.
  Upload error copy must live under `importExport.migration.errors.*`
  (`migrationUploadErrors.test.ts` enforces it).
- The in-request conversion cap is not there; it is the first step of this plan.

## Runtime facts checked 2026-12-08

- Production Temporal worker pods: Node v22.23.5, `require('node:sqlite')` works.
- Worker image is built from `ee/temporal-workflows/Dockerfile`
  (`FROM node:22-bookworm`); referenced by `docker-compose.ee.yaml`,
  `scripts/deploy.sh` and the e2e workflow. `Dockerfile.production`
  (`node:20-bullseye`) is referenced nowhere.
- Production web pods: Node v26.1.0.
- Local dev on Node 20: six conversion tests in
  `migrationSpreadsheetRoute.test.ts` fail with "node:sqlite is unavailable
  (Node >= 22.3 required)".
- Worker `package.json` has no `@alga-psa/migration-*`, `storage`, `assets`,
  `inventory` or `clients` dependency.

## How the worker thread loads the connectors (settled in C05)

The blocker below is resolved, and not by any of the three options it listed.
Node's own type stripping loads these sources once two small things are true:

1. **No non-erasable syntax.** Strip-only mode (the stable, unflagged kind in
   Node 22.18+ and 26) refuses parameter properties. There were exactly four,
   found with `tsc --erasableSyntaxOnly`: `AmpPackageBuilder`,
   `AmpPackageStructureError`, `ZipFormatError` and
   `AmpConnectorValidationError`. Each became a declared field and an
   assignment. `@alga-psa/core/formatters` has one too but resolves to its
   built `dist` at runtime, so it does not matter.
2. **A resolver for the extensionless relative imports.**
   `packages/migration-connectors/worker/extensionlessResolve.mjs` is a 20-line
   `resolve` hook that retries a missing relative specifier with `.ts` and as a
   directory index. `registerSourceLoader.mjs` registers it, and the thread is
   started with `execArgv: ['--import', <that file>]` — hooks are not inherited
   across the boundary, so each thread registers its own.

No `tsx`, no experimental flag, no second build of the three packages, and the
same `.mjs` entry (`worker/conversionWorker.mjs`) runs in every host: the
compiled Temporal worker, a CE `next start` server and a vitest run all resolve
it on disk from `packages/`, which both images carry.

Verified: `packages/migration-connectors` tests (76, including the C01
benchmark smoke, which now drives the production thread instead of its own
tsx-dependent copy — `benchmarkConversionWorker.mjs` is gone), and
`server/src/test/unit/migrations/conversionWorkerThread.test.ts`, which runs a
real conversion in the thread, watches a 50 ms timer throughout it, and trips a
16 MB ceiling to see `memory_limit`.

## What C06 removed, and where its coverage went

The body-carrying routes are gone (`/api/migrations/spreadsheet`,
`/api/migrations/upload`) and with them three suites that drove them:
`migrationSpreadsheetRoute.test.ts`, `migrationsRoutesBehavior.test.ts` and
`ampUploadRoutes.contract.test.ts`. What they asserted, and where it lives now:

- Route-shaped refusals (headers, declared sizes, body truncation, the C02
  stopgap): gone with the routes. The job-creation endpoint has its own refusal
  tests (`migrationJobCreationRoute.test.ts`), and file-set validation is the
  same `validateConnectWiseFiles`/`validateMspManagerFiles` code either way.
- Connector semantics (MSP Manager and ConnectWise conversions, reference
  preservation, source-account isolation, identity stability): these are the
  connectors' own behaviour and are covered in `packages/migration-connectors`
  (8 files, 76 tests) plus the real thread conversion in
  `conversionWorkerThread.test.ts`.
- Namespace derivation from the uploaded bytes and the fixed AMP MIME type on
  the stored package: asserted in `migrationPrepareHandler.test.ts`.
- The dialog's own behaviour: rewritten in `migrationUploadSource.test.tsx`
  against the session client.

Worth adding when an integration environment is at hand: a DB-level prepare run
(storage + Postgres) that replaces what the route tests used to prove end to
end.

## Test shapes in C05

T004 and T006–T008/T011 are specified as DB integration in the plan and ship as
unit tests over the real modules (fake knex, real package files, real thread):
this round had no provisioned integration database, and the existing
`ampMigrationPipeline.integration.test.ts` already covers staging against
Postgres. T009/T010 are real integration tests of the thread. The DB-level
prepare pipeline (storage + Postgres end to end) is still worth adding when an
integration environment is at hand; the descriptions in `tests.json` say what
each test actually is.

## The worker thread needs a loadable build (found while implementing C01)

C05 assumes a worker thread can be pointed at the conversion code. It cannot,
not as the packages ship today, and this is the thing to settle before C05
starts.

- `node -e "import('@alga-psa/migration-connectors')"` on Node 22.23 and 25
  gets as far as `src/index.ts` — type stripping loads it — and then fails
  `ERR_MODULE_NOT_FOUND` on `./framework`. Every relative import in
  `migration-connectors`, `-sdk` and `-spec` is extensionless, which Node ESM
  does not resolve for any extension, `.ts` included.
- A worker thread does not inherit its parent's module customization hooks, so
  even under `tsx` a `.ts` worker entry fails the same way. The benchmark's
  worker is therefore a plain `.mjs` that imports the loader it is handed in
  `workerData` before it imports the connector. That works for a benchmark; it
  is not a production answer, because a `next start` web pod has no `tsx`.
- So each host needs something different: the Temporal worker compiles these
  packages into `dist` through its tsconfig paths and `tsc-alias --resolve-full-paths`
  (which is what gives the emitted JS its extensions), and could run a compiled
  worker entry. The Next server has no such build, and webpack will not emit a
  worker entry file.
- The ways out, roughly: give the three packages a real build and have the
  worker entry import `dist`; or rewrite their relative imports with explicit
  extensions (`allowImportingTsExtensions` + `rewriteRelativeImportExtensions`,
  TS 5.7 has both) so plain Node can load the sources directly; or run
  conversion in a child process in CE and keep worker threads for the Temporal
  worker only. The first is the smallest change to the packages and the largest
  to the images; the second touches every import in three packages but nothing
  else; the third leaves CE's event loop as it is today.
- Nothing in C01–C04 depends on this. C05's F019/F020 do, entirely.

## Where the plan stands (end of the C05–C07 round)

Shipped: C01–C07. Phase 1 is complete except for streaming conversion and the
raised limits, which are its last two groups.

- **C08 (streaming conversion)** not started. It is the largest remaining piece:
  `AmpPackageBuilder.write` takes all rows at once, so incremental writes mean
  reworking the builder and the zip writer as well as `csv/parse.ts` and
  `csv/engine.ts`, with byte-for-byte parity over the existing fixtures. The
  `convert-stream` benchmark stage already exists and reports itself
  unavailable, so the measurement is ready the moment it lands.
- **C09 (raised row limits)** deliberately not started: it depends on C08 by
  measurement, not just by order. At the measured 203 rows/s and 5.4 KB/row,
  5,000,000 rows of one entity would need about 6.8 hours and 27 GB of heap, so
  raising the limit before conversion streams would advertise an import that
  cannot finish.
- **C10/C11 (phase 2: worker-loadable staging, native apply)** not started.
  C05's hand-off (the forwarded `migration_stage` job) is what C10 removes, and
  the appliers' `@alga-psa/assets/actions` import is still the one server-action
  dependency in the way.

What that deferral costs, stated plainly so nobody reads this branch as the
whole plan. Four of the PRD's acceptance criteria are **not** met yet:

- "A source with more than 500,000 rows of one entity imports as one package" —
  `AMP_LIMITS.rowsPerEntity` is still 500,000 (C09).
- "Converting a multi-hundred-megabyte export keeps worker memory within the
  configured ceiling" — at 5.4 KB of heap per source row, a 500 MiB CSV wants
  about 27 GB against a 768 MB ceiling, so it cannot be converted (C08). Since
  the fifth review round such a selection is **refused before it is uploaded**
  (`MAX_CONVERTIBLE_SOURCE_BYTES`, 64 MiB) rather than failing with
  `memory_limit` after the bytes have moved. Everything at or near the
  incident's shape (57 MB, 76,700 rows, 568 MB peak) does convert, which is
  what this branch set out to fix.
- "In Enterprise no web pod runs conversion, validation, staging or apply" —
  conversion and validation are native in the worker (C07); staging is still a
  forwarded `migration_stage` job and apply is still forwarded (C10/C11).
- The 250 MB `AMP_MAX_PACKAGE_BYTES` went away with the routes that used it, so
  a stored package is already bounded by the 500 MiB storage upload limit alone
  (part of F052). `docs/reference/amp/security.md` is still accurate because the
  row limits have not moved; C09 is what changes both.

## Review round (defects found after C05–C07, all fixed)

- **Conversion notes were produced and discarded.** The thread returned
  `conversionDiagnostics` and the handler dropped them, so an operator was no
  longer told about a skipped row, an unresolved reference or a column carried
  as a custom field — and the 13 `importExport.migration.conversion.*` strings
  in every locale had no reader. They are persisted now as the job's
  `conversion` report (bounded, with the count behind the bound, which the
  thread also reports) and rendered by `MigrationJobDetail` through the same
  translation map the dialog used.
- **Abandoned uploads were swept by nothing.** The dialog commits every file
  before it asks for a job, so a refusal from job creation left bytes with no
  job row, no document row and no sweeper: `expireUploadSessions` only touches
  `active`/`completing`, and `cleanupMigrationSources` walks `migration_jobs`.
  `cleanupOrphanedMigrationUploads` now walks completed `migration-source`
  sessions whose file no job names, after `AMP_RETENTION.abandonedPackageHours`
  so a job still being created is never raced, and clears `file_id` as its
  marker.
- **The empty-package refusal was lost on the `.amp` path.** Only the converted
  branch checked for importable rows. Both branches now ask
  `requireImportableRecords` of the thread's row counts, so the host still
  never opens a package to answer it. `MigrationStager.hasImportableRecords`
  stays as the integration suite's package-shape helper and has no production
  caller.
- **Nothing serialized two prepare attempts.** `converting` must stay claimable
  for a dead host's job, but a live attempt could be claimed beside itself —
  pg-boss re-queues a job past its 15-minute default expiry. Two attempts hash
  differently (`package_id: randomUUID()`, `created_at: now`), so the first
  one's staging would re-hash the second one's bytes and fail with
  `checksum_mismatch`. An attempt now stamps `updated_at` every minute and only
  a claim unstamped for five may be taken over.
- **The 4-hour activity timeout was unreachable.** `TemporalJobRunner`
  hard-coded `workflowExecutionTimeout: '1h'`, so the workflow was terminated
  while its activity kept writing to `migration_jobs` and the runner's `jobs`
  row stayed `processing` with no reconciler. Both runners now read the
  handler's declared `timeoutMs` — Temporal as the workflow budget for all
  attempts, pg-boss as `expireInSeconds` — with the previous values as floors,
  so no other job is cut shorter than it is today.

## Second review round (five defects, all fixed)

- **A prebuilt `.amp` package could not be uploaded at all** — the regression
  this branch introduced. The dialog's first source option is one choice for two
  source types ("AMP package or generic CSV/XLSX"), its file input accepts
  `.amp`, but the body it posted always said `sourceType: 'generic'`, and
  `validateFileSet` only accepts a `.amp` name under `amp`. Every package was
  refused with `AMP_SPREADSHEET_INVALID` ("that spreadsheet could not be read")
  *after* its bytes were committed to storage, where they waited for the orphan
  sweep, and the handler's whole `.amp` branch was unreachable from the product.
  `migrationSourceTypeForSelection` (in `lib/migrations/types.ts`) now derives
  the type from the file; the dialog calls it and the job endpoint's own test
  drives its output through the route, so the two halves are joined by a test
  rather than by hope.
- **A job could sit in `converting` forever.** The handler records a reason for
  every failure it survives, but a host killed between the claim and the answer
  records nothing: in EE nothing re-delivers before the activity's four-hour
  timeout, and once both attempts are spent nothing re-delivers at all. No
  maintenance sweep looked at `converting`, `reconcileMigrationRunnerFailure`
  only looks at `queued`/`applying` (and a prepare job never fills
  `migration_jobs.job_id`, which is what that reconciler reads), and both
  screens poll transient states indefinitely — a permanent spinner.
  `reclaimAbandonedPreparations` now fails a `converting` job whose claim has
  gone unstamped for `PREPARE_ABANDONED_MS` (three takeover windows: a live
  attempt stamps fifteen times inside it), from the existing
  `recover-file-uploads` sweep, which runs every five minutes. New reason code
  `preparation_abandoned`, translated in all eleven locales. The sources are
  kept, so a later delivery or a re-upload can still convert them, and because
  the attempt's own final transition is not state-guarded, a slow attempt that
  wakes up and finishes still writes its own outcome over the sweep's.
  Cancelling from `converting` is deliberately still refused: the conversion is
  a worker thread on another host with no cancellation channel, so a cancel
  would only disagree with the attempt that is still running.
- **The declared two prepare attempts were inert in EE.** `executeJobHandler`
  returns `{ success: false }`, which fails the *workflow*, not the activity, so
  the `maximumAttempts: 2` policy the prepare workflow declares never applied —
  while CE's pg-boss retried the same codes. The quote-finalization special case
  became `ACTIVITY_RETRYING_JOBS`, which `migration_prepare` joined: it rethrows
  only `source_missing` / `conversion_timeout` /
  `conversion_worker_unavailable` and records every terminal failure itself.
- **`GET /api/migrations/export` lost all of its coverage.** The deleted
  `migrationsRoutesBehavior.test.ts` also pinned the untouched export route (the
  AMP-2 ZIP content type/length/disposition, the temp-package dispose, the 403).
  Those claims live in `migrationsExportRoute.test.ts` now, with a session-less
  caller added.
- **One refusal landed in two states.** A connector validates its own output and
  raises `AmpConnectorValidationError`, so the thread reported `package_rejected`
  and the handler's catch wrote `failed`, while the `.amp` and spreadsheet paths
  return an invalid validation and write `rejected`. An over-limit ConnectWise
  export read as "Failed" and an over-limit spreadsheet as "Rejected" for the
  same cause; the acceptance criterion says Rejected. Both now write `rejected`
  with the validator's findings, and the thread reports the count behind its
  200-finding bound on the failure message too, so a raised refusal can say what
  it left out.

## Third review round (one defect: the worker imported OSS server code)

C07 registered `migration_prepare` natively in the Temporal worker but left the
handler in `server/src/lib/jobs/handlers/`, imported through the worker
tsconfig's `@/*` → `../server/src/*` mapping. That type-checks, the worker's own
build succeeds, and every test on the branch passed — while
`ee/temporal-workflows/dist/server/src/lib/jobs/handlers/` proved the build was
compiling the Next.js server tree into the EE worker's dist, which
`docs/architecture/temporal-worker-job-execution.md` and
`eePackagesRelocationAudit.contract.test.ts` both forbid. The audit test failed
deterministically; nothing in this plan had asked for an exception.

Fixed by the pattern the same file already uses for `kbArticleImportHandler`:
the handler moved to `@alga-psa/jobs/handlers/migrationPrepareHandler`, and the
eleven conversion helpers it needs
(`conversionWorker`, `conversionThresholds`, `migrationFailure`,
`migrationJobNames`, `migrationSourceFiles`, `packageFile`, `preparationClaim`,
`spreadsheetNamespace`, `mspManagerUpload`, `connectWiseUpload`,
`migrationUploadErrors`) to `@alga-psa/jobs/lib/migrations/`, unchanged. Nothing
in that graph reaches outside `@alga-psa/*` and `node:*`, which is what made the
move mechanical.

- The source-type vocabulary the handler branches on was the one piece still in
  the server's UI-facing `lib/migrations/types.ts`. Only the three members moved
  (`sourceTypes.ts`); the barrel re-exports them, so the dialog, the endpoint
  and `migrationSourceTypeForSelection` keep reading one list.
- No path-alias config changed: `@alga-psa/jobs/*` → `packages/jobs/src/*`
  already resolves `@alga-psa/jobs/lib/migrations/…` in tsconfig.base, the
  server tsconfig, both server vitest alias sets and the worker tsconfig, the
  same way `@alga-psa/jobs/lib/forwardedJobCompletion` does. The package gained
  the matching `./lib/migrations/*` export and tsup entry, plus the
  `@alga-psa/inventory` / `migration-sdk` / `migration-spec` dependencies the
  handler brought with it.
- The two Dockerfile load guards now import
  `dist/packages/jobs/src/lib/handlers/migrationPrepareHandler.js` — the layout
  `kbArticleImportHandler` already compiles to.
- Tests keep the handler's suites where the migration suites live (server lane,
  specifiers updated), and two new guards pin the boundary itself: the prepare
  graph in the package names no server-tree module
  (`migrationPrepareHandlerPortability.contract.test.ts`), and the worker's
  activity module imports the handler from the package
  (`migration-apply-forwarding.test.ts`). Both fail on a `@/…` import that
  type-checks.

## Fourth review round (the worker had no file store)

C07 moved conversion into the Temporal worker but moved only the **code**. The
worker is its own deployment with its own environment, and
`packages/storage/src/config/storage.ts` resolves the provider from that
environment alone: `STORAGE_DEFAULT_PROVIDER` (`local` when unset, rooted at
`STORAGE_LOCAL_BASE_PATH` or `<cwd>/tmp/storage`), with `EDITION=enterprise`
additionally required before `StorageProviderFactory` will build the s3
provider. Neither `docker-compose.ee.yaml`'s `temporal-worker` (no storage env,
no `files_data` mount, unlike `server` and `workflow-worker`) nor the hosted
values (`STORAGE_S3_*` but no provider and no edition) set them. So in
Enterprise — the deployment this plan exists to fix — prepare claimed the job,
`downloadMigrationSources` looked for the uploaded sources in an empty
directory inside the worker container, and every import ended `failed` /
`source_missing` telling the operator to upload their files again.

What this round changed:

- `docker-compose.ee.yaml`: the worker now gets `EDITION`,
  `STORAGE_DEFAULT_PROVIDER`, `STORAGE_LOCAL_BASE_PATH`, the `STORAGE_S3_*`
  pass-through and the shared `files_data:/data/files` mount — the same shape
  `docker-compose.e2e-emulators.yaml`'s worker already had, and the reason that
  stack's EE job could have caught this.
- The hosted values live in `nm-kube-config/temporal-worker`, outside this
  repository, so they are an **operator step**, now written down in the PRD's
  Rollout section and in `docs/architecture/temporal-worker-job-execution.md`
  ("A native job that touches tenant files needs storage env"), with the
  `EDITION=enterprise` half spelled out: `STORAGE_DEFAULT_PROVIDER=s3` alone
  makes the factory throw "S3 storage provider is only available in Enterprise
  Edition".
- Diagnosis no longer depends on someone remembering this. Every storage read
  failure in prepare names the store it looked in
  (`describeStorageTarget`, `@alga-psa/jobs/lib/migrations/storageTarget`), so
  the failure details read `provider=local basePath=/app/ee/temporal-workflows/tmp/storage`
  instead of only "no longer available", and
  `initializeJobHandlersForWorker` warns at boot when no provider was set (and
  when s3 was asked for without the edition).
- `migrationStorageTarget.test.ts` pins both halves: the failure text, and the
  compose service's provider/edition/base-path/volume — the base path asserted
  equal to the `server` service's, in the style of `storageLimitDefaults.test.ts`.

Deliberately not done: making an unset provider refuse the job outright. A
self-hosted EE stack on the local provider with a shared volume is a legitimate
configuration where the default works, so a hard refusal would break working
deployments; the boot warning plus the named store is what distinguishes
misconfiguration from a deleted upload.

Also this round: the two deleted body-carrying routes were still advertised in
`docs/openapi/route-inventory.json`/`.csv` and `schema-coverage.json`, which
feed `server/src/lib/api/openapi/backfill.ts` and therefore the three published
`sdk/docs/openapi/*.json` specs. The inventory is surgically corrected (the two
removed, `/api/migrations/jobs` added in the generator's own shape and sort
order, rather than regenerating it and adding ~50 unrelated placeholder paths)
and the specs regenerated from it with `npm run generate:openapi`, which is the
artifact the drift gate checks.

## Fifth review round (five defects, and a merge that had to happen here)

**`origin/main` is merged into the branch now (42 commits).** The branch was
behind, and two of main's files are ones this branch deletes
(`/api/migrations/spreadsheet` and its test), so the merge produced
modify/delete conflicts that someone else would otherwise have resolved — and
resolving them by taking the deletions silently drops **main's single-workbook
upload** (`8e7e3922be`, landed the same afternoon): a lone
`MSPManager-Export.xlsx` would have gone back to `AMP_MSP_FEED_UNKNOWN`,
"Unrecognized files", with the operator's bytes already committed. Git's rename
detection carried main's rule into the relocated validator in
`@alga-psa/jobs`; it is kept, adapted to the `FileSetBounds` signature, and the
dialog hint arrived with the merge in all eleven locales. The job path needed
nothing else: `conversionFor` already downloads each validated file under the
connector's own canonical name, which for this case is `workbook.xlsx`, and
`readWorkbookFeeds` claims any `.xlsx` in the directory not named after a feed.

The merge also exposed a defect neither side had on its own: main's
`MspManagerMissingFeedsError` declares its field as a **constructor parameter
property**, and the conversion thread loads this package's sources through
Node's type *stripping* (`registerSourceLoader.mjs`), where that syntax raises
`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` and takes the whole connector graph with
it. Every background conversion failed after the merge — caught by the probe in
`conversionWorkerThread.test.ts` and the `convert-worker` stage of the benchmark
smoke test, both of which went red. The field is declared and assigned instead,
with the rule written next to it: no parameter properties, enums or namespaces
anywhere under `packages/migration-connectors/src`.

The five findings:

1. **The dialog advertised a limit conversion does not have.** It read the
   storage policy (500 MB per file) while the 768 MB thread ceiling tops out
   near 85 MB of ConnectWise-shaped CSV, so an 80–300 MB export uploaded for
   minutes and then failed `memory_limit` — worse than before this branch,
   where an oversized input was refused before any byte moved. New
   `MAX_CONVERTIBLE_SOURCE_BYTES` = 64 MiB bounds any selection that has to be
   converted: 8.75 MB of heap per MB of source (433.9 MB for 47.3 MB) over a
   ~20 MB floor puts the ceiling at ~85 MB, 64 MiB is that with a margin for
   denser rows, and the incident's own 57 MB export is inside it. Enforced at
   the endpoint (`AMP_CONVERSION_SIZE_EXCEEDED`, before a row exists) and in the
   dialog (before the upload), with a prebuilt `.amp` package — validated, not
   converted — left on the storage limit alone. This is a **deliberate
   deviation from FR27** ("no separate ceiling is introduced") for as long as
   C08 is deferred; C08 is what removes it.
2. **Nothing bounded concurrency.** `workerConfig.ts` allows ten concurrent
   activities per worker and each native prepare may hold a 768 MB thread on a
   2 CPU / 2 GiB pod, so three imports together would OOM-kill the worker and
   every unrelated job on it (PRD Open Question 3). The answer:
   `conversionSlots.ts` allows one conversion per process
   (`MIGRATION_CONVERSION_CONCURRENCY` raises it), the gate is taken before the
   job is claimed, and a host with no free slot **reschedules the job five
   minutes out** rather than waiting inside its activity — waiting there would
   hold one of those ten slots for the length of a conversion. The bound lives
   with the job, so CE's pg-boss host gets it too.
3. **`inspecting` had no reconciler.** `reclaimAbandonedPreparations` swept only
   `converting`; a job whose `migration_stage` delivery was lost sat in
   `inspecting` forever (the prepare attempt had already returned success, and
   the trusted validation result travelled in that delivery, so it can never be
   re-staged). `inspecting` is swept on the same window now, and the stage
   handler stamps `updated_at` every minute while it writes so a large
   package's batched inserts are not mistaken for a dead host. One failure code
   for both halves (`preparation_abandoned` — one operator action, "upload the
   files again"), with the stored detail naming which half stopped.
4. **Storage internals reached the tenant.** `storageTarget.ts` put
   `basePath=…`/`bucket=…` into `migration_jobs.error`, which the job detail
   renders verbatim to any tenant user with `import_export:manage`.
   `describeStorageTarget` now returns the provider alone and the new
   `storageTargetDetails` adds the path or bucket for the host's log, which is
   logged at both storage read sites, so diagnosis is unchanged.
5. (The workbook regression above, which the reviewer rated fail-level.)

Not changed, deliberately: the precise `AMP_MSP_FEED_MISSING` answer main's
route gave for a workbook that lacks feeds. A lone workbook's contents are
unknown until it is parsed, which now happens in the background, so the job
fails with `conversion_failed` and the connector's message — which names the
missing feeds — in Failure details, the same convention every other connector
refusal on this branch already uses.

C08–C11 remain deferred, with the accounting above unchanged.

## Sixth review round (one defect: the ceiling was void under a host heap flag)

`resourceLimits.maxOldGenerationSizeMb` is a *constraint*, and V8 takes the
process-global `--max-old-space-size` over any constraint — so on a host started
with that flag the 768 MB conversion ceiling did not exist at all. Measured on
the worker image's own runtime (`node:22-bookworm`, v22.23.5, `--cpus=2
--memory=2g`): a thread started with `maxOldGenerationSizeMb: 16` is
`ERR_WORKER_OUT_OF_MEMORY` on a clean host, and with
`NODE_OPTIONS=--max-old-space-size=4096` it allocates past a gigabyte until the
container is **OOM-killed, exit 137** — the incident shape, moved from the web
pod to the worker. Hosts carrying the flag today: `Dockerfile.dev` (4096),
`server/package.json`'s `test` script (4096), the CI server-unit shard (8192).
The one test that would have caught it was disabled by the same flag.

The flag cannot be set per thread (`execArgv` refuses it with
`ERR_WORKER_INVALID_EXEC_ARGV`), but it can be taken out of effect while the
thread's isolate is created: V8 reads it when it configures a heap, and the
host's own heap was configured at startup. `runConversionTask` parses the flag
once at load — `process.execArgv` first, then `NODE_OPTIONS`, and deliberately
not re-read per call, because a process that later sets `NODE_OPTIONS` for the
children it spawns would otherwise have a flag *installed* and the ceiling of
every other thread it starts voided — sets `--max-old-space-size=0` before
`new Worker()`, and restores it on `online`, refcounted so concurrent
conversions cannot restore it early. Verified on v22.23.5 through the real
`execArgv` loader: a 768 MB ceiling gives a 792 MB thread heap with no flag,
with `NODE_OPTIONS=4096`, and with `--max-old-space-size=8192` on the command
line, while the host keeps its own 1048 / 4120 / 8216 MB in the three cases.

Backstop, because that leans on V8 behaviour: the thread compares its own
`heap_size_limit` against `workerData.heapCeilingMb` — `heapCeilingAllowanceMb`
= 1.5× the ceiling + 256 MB, because the young generation adds a runtime-chosen
24 MB on Node 22.23 and 192 MB on 25.8, constant across ceilings from 16 to
1024 MB — and refuses with `memory_limit` **before reading a row** when the
ceiling is not in effect. A future Node that stops honouring the suspension
fails the job loudly instead of OOM-killing the host.

Tests (`conversionWorkerThread.test.ts`, five now): the flagged-host case puts
the flag into effect itself with `setFlagsFromString`, asserts that a plain
thread asking for 16 MB really is handed the host's 4 GB (the hazard, proven
rather than assumed), then asserts the conversion still fails `memory_limit`
*through V8's ceiling* — by message, so a regression to the backstop is visible
rather than silently green — and that the host's own heap limit is unchanged
afterwards. Green with the flag and without it; red with the suspension removed,
checked both ways. The fifth test forces the backstop with
`heapCeilingAllowanceMb: 8`.

Not changed: `benchmarkConversion.ts`'s `convert-worker` stage starts the entry
itself, so its `--memory-mb` ceiling is still void on a flagged host — measure
ceiling behaviour on a host with no `--max-old-space-size`.

Release notes this branch still owes its operator (both unchanged by this
round, neither fixable in code here):

- the hosted Temporal worker needs `STORAGE_DEFAULT_PROVIDER` and `EDITION` set
  in `nm-kube-config`, or every EE import ends `failed` / `source_missing`;
- migration `20261208140000`'s `down` deletes every `migration_jobs` row with a
  null `package_sha256`, so a rollback discards the jobs the new flow created.

## Limits: why they exist and what raising them touches

- `packages/migration-spec/src/limits.ts` calls them security limits: a package
  is untrusted input, and the reader, builder and validator all enforce them
  (zip entry counts, expanded size, rows). They stay as ceilings; values rise.
- Documented in `docs/reference/amp/security.md` and `spec.md`.
- `server/src/lib/migrations/workspaceExport.ts` uses `rowsPerEntity` as the
  bound for an export it loads into memory, so the export side needs its own
  bound when the import limit rises.
- Storage: `DEFAULT_MAX_FILE_SIZE_BYTES` is 500 MiB (`STORAGE_S3_MAX_FILE_SIZE`
  overrides). Upload sessions and `StorageService.uploadStream` enforce it.
  Decision: migration sources and packages live within it for now.
- Route constant `AMP_MAX_PACKAGE_BYTES` (250 MB) caps the converted package
  today.

## Production worker capacity (checked 2026-12-08)

- Temporal worker: 2 replicas, limits 2 CPU / 2 GiB, requests 500m / 768 MiB.
- `/tmp` is on the node's overlay disk (33 GB free, 85% used at the time).
- Web pods: limits 8 CPU / 16 GiB.

## Measuring thresholds locally

Possible, with one caveat: local CPUs differ from production, so apply a margin.

- Needs Node >= 22.3 (`node:sqlite`). Run inside the worker image
  (`ee/temporal-workflows/Dockerfile`, `docker-compose.ee.yaml`) rather than the
  host, with `--cpus=2 --memory=2g` to mirror production.
- Event-loop blocking: `perf_hooks.monitorEventLoopDelay()` max/p99 while the
  stage runs. The budget is the liveness probe: 10 s timeout, 30 s period, 3
  failures.
- Memory: peak RSS and heap (`process.memoryUsage()`, or the worker thread's
  `resourceLimits` to find the size that trips a given ceiling).
- Inputs: generated ConnectWise-shaped CSVs at several row counts, plus the
  known 57 MB shape (~21k tickets, ~46k notes) that blocked for over two minutes
  in production.

## Benchmark results (C01, measured 2026-12-08)

Script: `packages/migration-connectors/scripts/benchmarkConversion.ts`
(`npm run benchmark:conversion -w @alga-psa/migration-connectors -- --scale 0.1`).
Every stage runs in its own child process, so `process.resourceUsage().maxRSS`
is that stage's own peak. `--scale 1` is the incident shape; `--scale 0.1` is a
tenth of it.

Reproduce under the production worker's Node and limits — `node:22-bookworm` is
the base of `ee/temporal-workflows/Dockerfile` and its Node (22.23.5) matches
the worker pods, so the image itself does not have to be built:

```bash
docker run --rm --cpus=2 --memory=2g -v "$PWD:/repo" -w /repo node:22-bookworm \
  sh -c 'npm i -g --silent tsx@4 && \
         tsx packages/migration-connectors/scripts/benchmarkConversion.ts --scale 0.1'
```

`--scale 0.1` (4.7 MB of source over six files, 7,670 AMP rows), node v22.23.5,
linux/arm64, 2 CPU / 2 GiB:

| stage | wall ms | loop max ms | loop util | peak RSS MB | heap MB |
| --- | --- | --- | --- | --- | --- |
| generate | 36 | 10 | 0.874 | 105.8 | 24.4 |
| convert-inline | 35,730 | 63 | **1.000** | 188.2 | 60.1 |
| convert-worker | 37,745 | 18 | **0.001** | 226.4 | 19.6 |
| validate | 840 | 0 | 1.000 | 172.2 | 46.3 |
| stage-read | 65 | 0 | 1.000 | 120.6 | 23.5 |

`--scale 1`, the incident shape (47.3 MB over six files, 76,700 AMP rows),
same image and limits:

| stage | wall ms | loop max ms | loop util | peak RSS MB | heap MB |
| --- | --- | --- | --- | --- | --- |
| generate | 265 | 10 | 0.827 | 111.1 | 26.8 |
| convert-inline | 377,071 | 349 | **1.000** | 567.7 | 433.9 |
| convert-worker | 430,207 | 95 | **0.001** | 628.8 | 18.7 |
| validate | 6,745 | 6,749 | 1.000 | 483.4 | 319.5 |
| stage-read | 653 | 656 | 1.000 | 133.5 | 23.9 |

What the numbers say:

- **Conversion owns the loop.** Utilization is 1.000 for the whole 35.7 s, and
  for the whole 6.3 minutes at the incident shape. `monitorEventLoopDelay` alone
  hides this (max 63 ms, 349 ms): each `node:sqlite` write is shorter than the
  histogram's resolution, so a long run of short blocks reports as a responsive
  loop. Utilization is the metric to watch; the stage is bracketed by two loop
  turns so a wholly synchronous stage cannot report 0.
- **The worker thread works.** Same conversion, 5.6 % more wall time at the
  small shape and 14 % at the incident shape, and the host thread's utilization
  drops from 1.000 to 0.001 with a 95 ms worst tick — a health check is answered
  throughout. This is the FR10/FR16 evidence.
- **Rate, and it is linear.** 0.132 MB/s and 215 rows/s at a tenth of the
  incident; 0.125 MB/s and 203 rows/s at the incident itself. The incident's
  8-CPU web pod managed 57 MB in about 120 s = 0.475 MB/s, so this container is
  3.8x slower than a web pod. That gap is the margin for the stopgap.
- **Memory.** About 5.4 KB of heap per source row above a ~20 MB floor
  (433.9 MB at 76,700 rows; 60.1 MB at 7,670). Peak RSS reaches 568 MB for the
  incident shape, so conversion in a web pod is also a memory cost that grows
  with the input, exactly as NFR2 says it must not.
- **Validation blocks too**, just far less: 88 µs per row, 6.7 s for the
  incident shape at utilization 1.000 — enough on its own to miss a liveness
  probe, which is why validation joins conversion in the worker thread rather
  than staying behind. Reading the package back in staging batches costs 653 ms,
  under 0.2 % of conversion. Staging's real cost is its database writes, which
  this script deliberately does not measure.

Thresholds derived from this, as constants in
`packages/jobs/src/lib/migrations/conversionThresholds.ts`:

- `MAX_IN_REQUEST_CONVERSION_BYTES` = 1 MiB was the FR24 stopgap: 8.4 s at the
  container's rate, 2.2 s at the web pod's; both inside the liveness probe's
  10 s timeout, with the 3.8x rate gap as the margin. It went away with the
  body-carrying routes in C06, so the constant no longer exists — the number is
  kept here because it is what the measurement justified.
- `CONVERSION_WORKER_MEMORY_LIMIT_MB` = 768. At 5.4 KB/row that carries about
  140,000 rows — roughly twice the incident's 76,700 — and leaves the worker
  pod's 2 GiB for the host thread, SQLite's page cache and a second job.
- Consequence for FR25: at 203 rows/s and 5.4 KB/row, 5,000,000 rows would need
  about 6.8 hours and 27 GB of heap. The raised row limits are unreachable
  without streaming conversion, which is why C09 follows C08.
- `convert-stream` reports itself unavailable until C08 lands.

Still to measure: the size that actually trips a given `resourceLimits` ceiling.
The run that was meant to do it (`--scale 1 --stages convert-worker
--memory-mb 256`) used a fresh temporary directory with no generated input, so
it failed on the missing files rather than on memory. Pass the same `--dir` as
the generating run, or include `generate` in `--stages`.

## Apply dependencies (for the native-apply phase)

`server/src/lib/migrations/appliers/*` (~1,800 lines) import:

- already in the worker: `@alga-psa/db`, `shared` (ticket/contact/client models,
  ticket lifecycle helpers), `search` (ticket indexer, upsert), `event-bus`
  publishers, `workflow-streams`, `core`, `types`
- not in the worker: `@alga-psa/storage` (`fileUploadTransaction`,
  `StorageProviderFactory`), `@alga-psa/inventory/lib/*`,
  `@alga-psa/assets/lib/*`, `@alga-psa/clients/models`
- server-action entry point: `@alga-psa/assets/actions` (one import)
- server-local: `../types`, `../MigrationLedger`, `../workspaceMapping`,
  `../workspaceExport`, `../ticketBoardConfiguration`

The appliers and their server-local helpers have to move into a package, or be
compiled into the worker, for the worker to run them.

## Commands

```bash
# pod restart reason and events
kubectl get pod -n msp <pod> -o jsonpath='{range .status.containerStatuses[*]}{.name}{" "}{.lastState.terminated.reason}{" "}{.lastState.terminated.exitCode}{"\n"}{end}'
kubectl get events -n msp --field-selector involvedObject.name=<pod> --sort-by=.lastTimestamp
# proxy-side view of the request
kubectl logs -n msp <pod> -c istio-proxy --since=20m | grep api/migrations
```

## C08 — streaming conversion (2026-12-10, mc3)

Implemented incremental builder begin/appendRows/finalize, disk-backed identity
and origin lookups, bounded CSV chunks and row batches, per-row ConnectWise
column duplication, streaming validator scans/hash, and SQL reference checks.
MSP Manager CSV feeds replay streams for metadata lookups; OData JSON and XLSX
still load whole feeds/workbooks, as scoped by FR17. Removed the 64 MiB conversion
stopgap, its endpoint/dialog checks and both obsolete locale strings.

Local evidence (Node v25.8.1, macOS arm64; NOT production resource limits):
`node --import tsx packages/migration-connectors/scripts/benchmarkConversion.ts
--scale 4 --stages generate,convert-stream,convert-worker --dir <worktree>/.amp-benchmark-mc3
--memory-mb 768 --json`

```
generate:       ok (189.6 MB over 6 files), 707 ms
convert-stream: ok (306800 rows), 52205 ms, peak RSS 639.7 MB, final heap 62.1 MB
convert-worker: ok (worker, ceiling 768 MB, 306800 rows), 79107 ms,
                peak RSS 793.6 MB, host loop max 16 ms, utilization 0.002
```

The benchmark's direct thread does not neutralize host heap flags. T014 uses a
clean child with NODE_OPTIONS cleared and the production conversion entry:
`AMP_STREAM_MEMORY_TEST=1 npm test -w @alga-psa/migration-connectors -- streamingMemory`.
Result: **1 passed**, 96.10 seconds. Both 47 MB and 189 MB source shapes pass the
same **256 MiB sampled-heap bound**, with a real 768 MiB thread resource limit.
The initial test correctly refused Vitest's inherited 8192 MB flag; the clean
child fixes the measurement, rather than loosening the memory assertion.

T013 and connector regressions: **82 passed**, including byte-identical records,
identities/content hashes and diagnostics against the retained collecting engine
for ConnectWise/MSP Manager/spreadsheet fixtures. SDK: **57 passed**. Endpoint
and dialog: **24 passed**. SDK and connector TypeScript checks passed.

**NOT VERIFIED — missing provisioned mc3 application/Temporal namespace/worker
and Postgres.** No real import, taskQueue/namespace logs or production-image
2 CPU/2 GiB evidence can be claimed. No browser or operator environment used.

## C09 — raised limits (2026-12-10, mc3)

Set import limits to the approved 5,000,000 rows/entity and 20,000,000/package;
format packageBytes stays 1 GiB. Workspace export has its own 500,000-row bound.
Updated the security reference. The former 250 MB route cap was already absent
in the phase-1 base: `rg AMP_MAX_PACKAGE_BYTES packages/jobs server/src/lib/migrations
server/src/app/api/migrations` has no matches. The prepare handler calls
`validateSystemArtifact(size)` before `StorageService.uploadStream`.

Post-C08 local benchmark (Node 25.8.1, macOS; clean NODE_OPTIONS):
`node --import tsx packages/migration-connectors/scripts/benchmarkConversion.ts
--scale 4 --companies 500001 --stages generate,convert-stream
--dir <worktree>/.amp-limits-benchmark-mc3 --memory-mb 768 --json`

```
generate: ok (217.3 MB over 6 files), 1040 ms
convert-stream: ok (802001 rows), 70634 ms, peak RSS 692 MB, final heap 55.8 MB
```

Compared with 306,800 rows at 639.7 MB RSS/62.1 MB final heap, this supports
keeping the proposed row ceilings without raising the thread heap. The 1 GiB
format and 500 MiB default storage ceilings still bound disk artifacts. This is
not confirmation of maximum-capacity throughput or disk headroom in production.
T017's real 500,001-row package passes (14.74 seconds); count-boundary probes
exercise rejection at both new ceilings. T019 export-bound regression passes.
T018's opt-in `AMP_LARGE_PACKAGE_DB_TEST=1` integration writes a CSV, converts
more than 500k rows to >250 MiB, stores/downloads/stages it and checks storage
policy refusal. The handler unit test pins `package_too_large` from policy.

**NOT VERIFIED — missing isolated Postgres/storage/application/Temporal slot:**
T018 DB run, real needs_configuration transition, upload-session refusal in a
running slot, and FR31 production-image 2 CPU/2 GiB limit confirmation. Existing
upload-session policy tests remain the source-size coverage. No operator action
or shared infrastructure was touched.

## C10 — native staging (2026-12-10, mc3)

Extracted asset creation and its shared helpers into assets/lib/assetCreateCore;
the server action delegates. Migrated MigrationStager and shared migration types
into jobs/lib/migrations with server re-export barrels. Added worker dependency
metadata and clients path mappings. Native prepare stages the same local file
using its thread validation result, with no forwarded payload/checksum hand-off.
Deleted migration_stage handler, name, registry entry and worker forwarding.
Inspecting shares the prepare claim freshness predicate and heartbeat; stale
inspecting and sweep-failed jobs can restart from sources and stage idempotently.

Verification: worker `npm run build:ts -w temporal-workflows` passes. Plain Node
import of `dist/packages/jobs/src/lib/handlers/migrationPrepareHandler.js` prints
`Native prepare/stager dist import OK`. Focused preparation/stager/reclamation
and portability tests pass; asset creation/update behavior: **67 passed**.
Portability coverage includes the staging module and library/action boundary.
Updated extraction-sensitive tenant-scoping contracts. T021 is added to the DB
pipeline suite and compares rows, manifest and repeated entry-point delivery.

Forwarded-registration diff: removed
`registerForwardedJobHandler(MIGRATION_STAGE_JOB, { strict: true })`.
`migration_prepare` remains registered natively and self-tenanted in EE; CE uses
the same handler under pg-boss. The abandoned-preparation sweep still records
its existing failure reason after 15 minutes, and failed jobs remain claimable.

**NOT VERIFIED — missing isolated Postgres and provisioned Temporal worker,
namespace and application:** T021 DB execution, real staging logs/stack on
`alga-jobs`, absence of server staging activity in a live EE import, and CE
runtime flow. Static registration and module loading are not runtime evidence.

## C11 — native apply (2026-12-10, mc3)

Moved the apply graph and handler to jobs/lib/migrations/apply and
jobs/lib/handlers/migrationApplyHandler; server modules are re-export barrels.
DOCUMENT_TARGET_TYPES is independent of workspace export. Worker registration
calls the package handler directly, self-tenanted, and removes
`registerForwardedJobHandler(MIGRATION_APPLY_JOB, { strict: true })`.
Both migration_stage and migration_apply are absent from forwarding. CE retains
the pg-boss registration of the same handler without activity options.

Temporal owns the 30-second heartbeat interval and cancellation signal. Apply
has a four-hour activity timeout, two-minute heartbeat timeout, three attempts
and a 13-hour registry/workflow budget. Session loss/activity interruption keeps
the job applying; retry uses the transactional identity ledger. Terminal errors
remain recorded failures. Cancellation closes the dedicated direct lock session
and checks the signal before batches/records; persisted user cancellation still
uses cancel_requested_at. A redelivery finding the lock held retries rather than
silently completing. Existing runner-failure reconciliation covers exhaustion.

Local verification (no application/browser):

```
Native registration/heartbeat/workflow policy: 11 passed
Runner recovery + apply lock + portability: 47 passed
Related domain/I18n/write-path suites: 13 files passed, 269 tests passed
Relocation/board-field guard/cache rerun: 3 files passed, 48 tests passed
npm run build:ts -w temporal-workflows: exit 0
Every tsconfig path alias in the emitted worker was rewritten to a relative import.
Plain Node emitted-handler import: Native prepare/stager and apply dist imports OK
```

The initial related-suite run exposed stale source paths in contracts/guard
allowlists and a server-path mock that no longer intercepted the moved library.
Those paths were updated and all failed cases passed the focused rerun above.
The emitted import prints an existing formatting-package ESM type warning;
there is no handler load failure. Dockerfile now guards the apply dist path too.

T015 integration is implemented: force interruption after a committed entity,
resume through the package entry, assert unique created outcomes and identity
targets for clients/contacts/tickets/comments/assets, then repeat delivery.
A separate case checks persisted cancellation. The existing isolated Temporal
integration now invokes native activities on alga-jobs, asserts no
serverExecution metadata, and starts no forwarding subscriber. Its disposable
Redis remains private for domain events. Neither integration was executed here.

**NOT VERIFIED - missing provisioned mc3 Postgres, storage, application and
Temporal worker/namespace:** T015/T021 DB execution, actual worker handler stacks
and queue/namespace logs, server non-execution, SIGKILL between batches followed
by Temporal retry and duplicate-count assertions, and UI cancellation reaching
the worker. Unit interruptions are not worker-kill evidence. C09's >250 MiB DB
import/storage refusals and production-image limit confirmation remain unrun.
The implementation flags describe code/test presence, not runtime verification.

Operator proposals were not executed: hosted storage/edition/direct-DB values,
ephemeral disk review and Mission Control STORAGE_LOCAL_BASE_PATH worker-spec
fix remain outside this repository card. No container, database, namespace,
browser, shared infrastructure or CI watcher was started by this session.


## Review follow-up C08 — counts and evidence (2026-12-10, mc3)

F1 fixed: SDK validation and CSV conversion now expose the true diagnostic
count separately from their 500-item samples. SQL reference checks count all
matches before selecting a bounded prefix. ConnectWise/MSP Manager return the
count and carry it on validation exceptions; worker messages preserve it while
sending at most 200 findings. Native prepare and direct staging preserve the
same total. No diagnostic array grows with source size.

New diagnosticCounts tests exercise 1,200 duplicate source rows, 600 invalid values
plus 1,200 unresolved references, and connector rejection through the real
conversionWorker.mjs entry. Together with T013: 6 passed. SDK: 58 passed.
Prepare/runner focused tests: 23 passed; native-stager seam: 1 passed.
Both migration package typechecks and worker build passed; emitted prepare
and apply handlers import in plain Node. The formatting package emits its
existing MODULE_TYPELESS_PACKAGE_JSON warning without a load failure.

Also aliased row-origin fields so an entity label cannot shadow the diagnostic
source label. Documented Papa's parser-only pause: adding real awaited I/O to
the row consumer requires source-stream backpressure and a slow-consumer test.
The benchmark now explicitly describes convert-inline as the current streaming
connector; a whole-file comparison must run the pre-C08 revision separately.
No legacy implementation was reintroduced into production.

The newer operator ledger supersedes the earlier missing-runtime notes above.
Its artifacts remain in .verification-mc3/retry/ and were inspected this round;
they were not produced again. Excerpt from evidence.log:

```
range: 2ed5b31612..478441432e
source_bytes: 198833519
legacy_result: ERR_WORKER_OUT_OF_MEMORY at 768 MiB thread heap
worker_image: temporal-worker-dev:latest, Node v22.23.2
cpu_limit: 2; container_memory_limit_bytes: 2147483648
stream_peak_sampled_heap_bytes: 42225168
stream_peak_rss_bytes: 305856512; cgroup_peak_bytes: 1150722048
oom_kills: 0
parity: ConnectWise, MSP Manager and CSV records/identities/diagnostics
        byte-identical to 2ed5b31612
```

Sampling can miss transient peaks; successful completion within the enforced
thread/container ceilings is the stronger evidence. This follow-up started no
services or browser, touched no shared infrastructure and did not poll CI.


## Review follow-up C09 — consistent limits (2026-12-10, mc3)

Corrected the stale AMP decision record to match limits.ts and security.md:
5,000,000 rows/entity, 20,000,000/package; unchanged 1 GiB format ceiling;
stored artifacts remain limited by storage policy (default 500 MiB). The
workspace export still has its independent 500,000-row bound. Removed its
unused AMP_LINK_TARGETS import. T017 passed in this round's 58-test SDK run.

Existing slot evidence, inspected from .verification-mc3/retry/evidence.log,
large-package.log and upload-limits.log (not rerun):

```
package_bytes: 359043192
organization_rows: 500001
state: needs_configuration
storage_limit_bytes: 524288000
over_limit_artifact_rejected: true
over_limit_source_session_http: 413
```

This and the C08 constrained-image evidence support retaining the approved
ceilings; they do not establish staging throughput at 20 million rows or
production disk headroom. validateSystemArtifact remains the stored-artifact
policy check; the deleted body-carrying routes stay deleted.


## Review follow-up C10 — staging harness (2026-12-10, mc3)

Fixed the two T021 defects reproduced by the newer verification ledger:
compare grouped DB counts to nonzero baseline counts (products/vendor_products
are legitimately absent), and delete the test tenant's soft-deleted artifact
rows before its users so uploader/deleter foreign keys do not break teardown.
The record/payload/manifest equality and repeated-delivery checks remain intact.

**NOT VERIFIED - missing provisioned isolated database for the corrected T021
rerun.** No DB connection was attempted this round. The independent runtime
staging check from the earlier slot run did pass; this is distinct from T021.
Existing native-main.log / native-worker.log excerpts (paths abbreviated):

```
C10_NATIVE_STAGING_OK {"namespace":"amp-verify-mc3","taskQueue":"alga-jobs","workerPid":40547,"rows":6,"storage":"<worktree>/server/tmp/storage"}
Executing native migration handler:
  handler: handleMigrationPrepareJob
  namespace: amp-verify-mc3; taskQueue: alga-jobs
  stack: logNativeMigration -> job-activities.js -> invokeHandler
         -> executeJobHandler -> Activity.execute
```

The prior ledger confirms baseline record/manifest equality and CE pg-boss
completion. Forwarding remains absent. The checksum_mismatch failure mapping
is intentionally retained as compatibility for historical stored failure codes;
no current path emits it. Its removal is not needed to remove the hand-off.

Merge drift remains an integration prerequisite, not a new schema change in
this card: inspected origin/main writes planned_outcome_counts in
MigrationPlanner and clears it on rejection/re-stage in MigrationStager. This
branch has neither the column migration nor those newer planner changes. A
future merge must carry them into the relocated jobs modules; adding writes to
this branch alone would reference a nonexistent column. No merge was attempted.


## Review follow-up C11 — preserve CE expiry (2026-12-10, mc3)

F2 fixed: migration_apply timeoutMs is one hour again. Both job-handler type
surfaces now support workflowExecutionTimeoutMs, read only by TemporalJobRunner;
apply sets that budget to 13 hours for its existing three four-hour activities.
The runner uses the maximum of the default, declared timeout and workflow
budget, preserving the existing never-shorten contract. PgBossJobRunner still
reads only timeoutMs. Native integration registration uses the same split.
The architecture guide describes both budgets. Four runner tests pass,
including Temporal's 46800000ms workflow budget and pg-boss
expireInSeconds of 3600.

Prior verification artifacts inspected, not rerun in this follow-up:

```
C11_WORKER_KILLED {"oldPid":40547,"signal":"SIGKILL","committedIdentities":1,"state":"applying"}
apply-history.log: attempt 2; timeoutType TIMEOUT_TYPE_HEARTBEAT
C11_RESTART_RECOVERY_OK {"namespace":"amp-verify-mc3","taskQueue":"alga-jobs","newPid":40551,"identityCount":6,"counts":{"clients":2,"contacts":1,"tickets":1,"comments":1,"assets":1},"noServerExecution":true}
Executing native migration handler:
  handler: handleMigrationApplyJob
  namespace: amp-verify-mc3; taskQueue: alga-jobs
  stack: logNativeMigration -> job-activities.js -> invokeHandler
         -> executeJobHandler -> Activity.execute
```

The prior evidence records the first identity preserved and no duplicate domain
rows. forwarded-set.log contains neither migration_stage nor migration_apply.
The earlier pg-boss runtime reached needs_configuration and completed six
identities; this round's runner test additionally pins the restored expiry.

**NOT VERIFIED - missing provisioned browser slot for UI cancellation.** The
newer ledger defers interactive verification to browser_check. No browser or
runtime service was started here. No attempt was made to repeat the existing
1,195-test runtime round or monitor CI. SDK 58, connector parity/count 6,
prepare/runner 23 and stager seam 1 passed locally; both migration typechecks,
worker build and emitted-handler imports passed. T021's corrected DB run still
needs the isolated slot, as recorded under C10.

Operator proposals remain unexecuted: hosted storage/edition/direct-DB values,
worker-node ephemeral disk review, and Mission Control storage-path fix are
outside this repository. Hosted DB_HOST_ADMIN/DB_PORT_ADMIN remain a release
prerequisite; no hosted environment was inspected or changed. The earlier
cleanup.log confirms its disposable services were removed. This round cleaned
its temporary test artifacts and created no infrastructure. Nothing was pushed.

## Review F3/F4/F5 — C08 follow-up (2026-12-10, mc3)

Preserved all prior phase 2 implementation and phase 1 route removals. CSV quote
errors now count raw records across chunks before greedy blank filtering;
delimiter guessing retains the original greedy-blank heuristic. Four regressions
cover >130 KB input, LF/CRLF, multiline cells, blank records, unterminated quotes
and invalid closing quotes against Papa's whole-input error positions. The three
connector parity fixtures still produce identical records/hashes/diagnostics.
CSV + error-position + parity suites: **18 passed**.

Validator file ownership now probes a primary-keyed temporary count/size index
instead of scanning attachments per file. The 1,500-file regression confirms
`SEARCH amp_file_attachments USING PRIMARY KEY` and exact missing-blob diagnostic
totals. A missing indexed digest again emits the package-wide exact-index finding.
Cycle validation and native apply share a disk-backed Kahn queue, retaining FIFO
parent/source ordering with set-based updates. CROSS JOIN pins each tiny batch
as the outer loop for indexed parent probes (avoiding a full edge scan per batch).
Tests cover multiple parents, repeated edges, wide graphs, long chains, cycles,
FIFO parity at batch sizes 1/25/500, and the edge query plan. Original SDK suite:
58 passed; five new attachment/order regressions passed. Both migration package
typechecks passed. Updated conversionThresholds commentary to describe streaming
measurements and the whole-file XLSX/OData JSON exception, not legacy heap/row.

Prior runtime evidence was read from `.verification-mc3/current/evidence.log`:
198,833,519-byte CSV; legacy `ERR_WORKER_OUT_OF_MEMORY` at 768 MiB; streaming
sampled heap 42,136,648 bytes and RSS 297,033,728 bytes under 2 CPU/2 GiB.
This is prior-revision evidence, not a rerun. **NOT VERIFIED - missing provisioned
slot for T014 and the full conversion memory run on this revision.**

## Review F1 — C09 follow-up (2026-12-10, mc3)

The raised 5,000,000/entity and 20,000,000/package ceilings remain unchanged.
Fixed the web-process preflight gap: checkCarriedDates now keyset-pages 500
records, resolves only each comment page's (at most 500) parent tickets and
ledger-matched opening dates, and aggregates counts with at most 20 sample IDs.
The date/status fallback rules and one consistent `now` are unchanged. The
shared stagedRecordBatches helper is also used by the apply follow-up.

History planning + ordered-staging suites: 21 passed, including 1,201 tickets
and comments in each of two tenants, a ledger-matched existing opening date,
exact warning totals/samples and SQL limits on every payload read. These use
the connectionless SQLite/Knex fixture, not a provisioned Postgres database.
SDK row-limit tests passed in the C08 run; export's independent 500,000 bound
and the 1 GiB format ceiling remain intact. No route package cap was added.

Prior `.verification-mc3/current/evidence.log` confirms T018 stored/staged a
package above 250 MiB with 500,001 organizations, the storage-policy bound
524,288,000 bytes, and HTTP 413 on oversized upload sessions. That earlier
organization-only run does not measure the newly fixed ticket/comment path.
**NOT VERIFIED - missing provisioned Postgres/Temporal slot for full-scale
preflight/apply memory, T018 rerun, and reconfirming FR31 at the raised ceilings.**

## Review F5 — C10 follow-up (2026-12-10, mc3)

Asset tenant-scope contracts now inspect only the extracted getAssetWithExtensions
function for detail queries and the actual relationship action section for its
queries. They no longer concatenate the entire library to manufacture provenance.
Negative authorization-table and raw-query-root assertions cover the extracted
library as well. No asset creation or staging behavior changed.

Asset contracts: 3 passed. Handler portability: 4 passed. Relocation audit:
8 passed. Worker TypeScript build/alias rewriting and plain Node imports of
handleMigrationPrepareJob/handleMigrationApplyJob passed. A root-directory
invocation of the server audit found no tests; rerunning from server/ passed.

The newer card ledger and `.verification-mc3/current/evidence.log` supersede the
older T021-not-rerun note: corrected T021 passed before this revision. Its native
staging log names handleMigrationPrepareJob through executeJobHandler and
Activity.execute, namespace amp-verify-mc3, taskQueue alga-jobs, worker PID 53361.
**NOT VERIFIED - missing provisioned Postgres/Temporal slot for a current rerun.**
The forwarded registrations remain unchanged and exclude migration_stage/apply.

Added the requested deployment caveat to the architecture guide: an old
inspecting job with only a migration_stage delivery cannot be serviced after
that handler is removed; without a prepare retry it is swept as abandoned and
requires re-upload. Drain those in-flight preparations before deployment.

## Review F2 — C11 follow-up (2026-12-10, mc3)

Removed the all-payload self-reference branch from apply. A scratch SQLite graph
is populated from 500-row keyset pages, using only IDs/edges; its FIFO dependency
queue yields at most 25 IDs, then fetches only those staged payloads. The ledger
still controls target creation in the same transactions. Cancel/interruption
checks run while populating the graph and between ordered batches, and finally
closes/removes the scratch DB on success, failure or early iterator return.
Also paged the three later full-payload passes (deferred references, attachment
owners, content rewriting) at 25 records and capped the reference cache at
1,000 entries. Otherwise a large comment import would still exhaust memory
after its primary entity pass. Native registration, heartbeat/retry policy,
lock session and CE expiry remain unchanged.

Focused server checks: 52 distinct tests passed across history planning, ordered
staging, reference-cache eviction, apply lock, dispatch, preflight recovery and
board-selection caching. The 1,201-comment test has parent IDs after children,
asserts every SQL payload read has a bound, excludes another tenant, replays
order after an interrupted iterator, and checks cancellation before graph load
finishes. This is not a substitute for the DB ledger integration test. Worker
build/alias rewriting and plain Node imports of both native handlers passed.

Ran the emitted disk queue directly with Node 25.8.1 under
`node --max-old-space-size=768 --input-type=module`: 1,500,000 comment IDs, half
roots and half children, appended in batches of 500, consumed in batches of 25.
Both indexes and queue use the production SQLite configuration. Sampled after
every append/take; results in `.verification-mc3/review-order-memory.log`:

```
rows=1500000 batch=25 peakHeap=137777464 peakRss=447660032 wallMs=30710
```

This **graph-only microbenchmark** did not run in a 2 CPU/2 GiB container and
neither queried Postgres nor performed domain writes. It is not FR31 or T015
runtime verification. To reproduce after `npm run build:ts -w temporal-workflows`,
run from the worktree root (the DB is removed on exit):

```sh
mkdir -p .verification-mc3/review-tmp
TMPDIR="$PWD/.verification-mc3/review-tmp" node --max-old-space-size=768 --input-type=module <<'JS'
import { openWritableDatabase } from './ee/temporal-workflows/dist/packages/migration-sdk/src/sqlite.js';
import { SqliteRecordOrder } from './ee/temporal-workflows/dist/packages/migration-sdk/src/recordOrder.js';
import { rmSync } from 'node:fs';
const path = '.verification-mc3/review-tmp/order-mc3.sqlite';
const db = openWritableDatabase(path), order = new SqliteRecordOrder(db);
const count = 1500000, started = Date.now();
let peakHeap = 0, peakRss = 0, processed = 0;
const id = n => `comment-${String(n).padStart(7, '0')}`;
const sample = () => { const m = process.memoryUsage(); peakHeap = Math.max(peakHeap, m.heapUsed); peakRss = Math.max(peakRss, m.rss); };
try {
  for (let base = 0; base < count; base += 500) {
    order.append(Array.from({ length: 500 }, (_, offset) => ({ id: id(base + offset), parents: base + offset < count / 2 ? [] : [id(base + offset - count / 2)] })));
    sample();
  }
  order.begin();
  for (;;) { const batch = order.take(25); if (!batch.length) break; processed += batch.length; sample(); }
  if (processed !== count) throw new Error(`Lost records: ${processed}`);
  console.log({ rows: count, batch: 25, peakHeap, peakRss, wallMs: Date.now() - started });
} finally { db.close(); rmSync(path, { force: true }); }
JS
```

Prior runtime evidence (read, not rerun): `.verification-mc3/current/evidence.log`
records worker PID 53361 killed after one committed identity, followed by PID
53387 on activity attempt 2 after TIMEOUT_TYPE_HEARTBEAT, with six identities
and clients=2, contacts=1, tickets=1, comments=1, assets=1. Namespace
amp-verify-mc3, taskQueue alga-jobs; no server execution. CE pg-boss also completed.
**NOT VERIFIED - missing provisioned Postgres/Temporal slot for current T015,
full-scale preflight/apply memory and SIGKILL resume; missing browser slot for
UI cancellation.** No browser, localhost:3000, external service or operator
configuration was touched. No containers/databases were created; all new test
and benchmark scratch data was removed. Nothing was pushed.

Plan accounting: all original C08–C11 code/test artifacts and phase 1 route
removals were already implemented. This round addresses review F1–F5, updates
features/tests notes without treating implemented flags as runtime passes, and
adds the deployment-window release note. Operator proposals (hosted storage,
edition/direct-DB values, ephemeral disk review and Mission Control storage-path
fix) remain unexecuted as requested. Full provisioned verification remains the
explicit outstanding step; the existing organization-only benchmark cannot be
represented as a measured full-scale ticket/comment preflight/apply result.

## Conversion source-loader regression (2026-12-10, mc3)

The latest operator evidence, `.verification-mc3/revision-d00e80/evidence.log`,
supersedes earlier runtime passes: the constructor parameter property in
`SqliteRecordOrder` broke conversion's strip-only source loader. Reproduced
`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` on Node 25.8.1 with:

```sh
node --import ./packages/migration-connectors/worker/registerSourceLoader.mjs \
  --input-type=module -e 'await import("@alga-psa/migration-sdk")'
```

Replaced that parameter property with an explicit readonly field and constructor
assignment. The new SDK regression test starts plain Node with the production
source loader, imports the SDK source graph, constructs the disk queue and
checks parent-before-child output. It failed with the reported syntax error
before the fix and passes afterwards. This protects the source-loading path
that a TypeScript build or Vitest's own transpilation does not exercise.

Focused checks (logs in `.verification-mc3/loader-fix/`):

- SDK `recordOrder.test.ts`: 4 passed, including the new loader regression.
- Connector `diagnosticCounts`, `benchmarkConversion`, `streamingParity`:
  8 passed. All three fixtures retain byte-identical records/identities/
  diagnostics and equal content hashes; benchmark convert-stream succeeds.
- Server `conversionWorkerThread`, `mspManagerWorkbookJob`: 9 passed, including
  real conversion, validation, memory-limit failure/recovery and workbook input.
- SDK `npm run typecheck -w @alga-psa/migration-sdk`: passed.

Test commands, from the worktree root unless noted, with TMPDIR pointing to
`<worktree>/.verification-mc3/loader-fix/tmp`:

```sh
npm test -w @alga-psa/migration-sdk -- tests/recordOrder.test.ts
npm test -w @alga-psa/migration-connectors -- tests/diagnosticCounts.test.ts tests/benchmarkConversion.test.ts tests/streamingParity.test.ts
# From server/:
SKIP_DB_TESTS=1 VITEST_RECYCLE_FORKS=1 ../node_modules/.bin/vitest run src/test/unit/migrations/conversionWorkerThread.test.ts src/test/unit/migrations/mspManagerWorkbookJob.test.ts --coverage.enabled=false --maxWorkers=1
```

Plan audit: existing C08 builder/validator/CSV streaming, stopgap removal and
benchmark remain in place; this fixes the SDK they load. C09's 5,000,000/entity,
20,000,000/package, unchanged 1 GiB format ceiling, 500,000 export bound and
storage-policy check remain in place. C10's asset library, dependencies,
stager relocation, inspecting retry claims and native prepare remain in place.
C11's apply relocation, native activity, heartbeat/retry budgets, Docker guards,
ledger and lock/cancellation behavior remain in place. No forwarding registration
names migration_prepare, migration_stage or migration_apply. Body-carrying
upload/spreadsheet routes remain removed. No schema changes were needed.

Latest prior slot evidence (read, not rerun): C09 T018 stored/staged >250 MiB
and 500001 organizations; storage bound 524288000 bytes and oversized session
HTTP 413. C10 reached handleMigrationPrepareJob -> executeJobHandler ->
Activity.execute on amp-verify-mc3 / alga-jobs but failed conversion before
staging. C11 directly staged a fixture, killed PID 74862 after one identity,
and resumed PID 74899 on attempt 2 after TIMEOUT_TYPE_HEARTBEAT: six identities,
clients=2, contacts=1, tickets=1, comments=1, assets=1, no duplicates. These are
prior revision results, not current-revision runtime passes.

**NOT VERIFIED - missing provisioned Postgres/Temporal/storage slot** for the
current real import, T018/T021, EE/CE prepare completion, native worker stacks,
SIGKILL recovery and cancellation. **NOT VERIFIED - missing 2 CPU/2 GiB worker
image run** for current FR31 confirmation. Node 22 was not rerun locally; the
installed runtime is Node 25.8.1. UI verification is left to browser_check as
directed. No browser, localhost:3000, external service, shared infrastructure,
operator proposal or CI polling was used. The hosted storage/edition/admin DB
settings, disk-headroom review and Mission Control worker-spec fix remain
operator actions and were not performed. No containers or databases were created.

T014 local conversion-thread run also passed (102.42 seconds total):

```sh
AMP_STREAM_MEMORY_TEST=1 npm test -w @alga-psa/migration-connectors -- tests/streamingMemory.test.ts --silent=false --reporter=verbose
```

Evidence from `.verification-mc3/loader-fix/memory.log`:

```
scale=1 sourceBytes=49576338 peakSampledHeapBytes=102915760 heapLimitMb=960
scale=4 sourceBytes=198833519 peakSampledHeapBytes=142020464 heapLimitMb=960
Test Files 1 passed; Tests 1 passed
```

Both inputs convert and validate below the same fixed 256 MiB sampled-heap
assertion. The real worker uses maxOldGenerationSizeMb=768; V8 reports 960 MiB
for its total heap allowance on this runtime. Samples do not capture every
transient allocation. This local run is not a 2 CPU/2 GiB container measurement
or a provisioned-slot import, and does not replace those missing checks above.
The prior pipeline already demonstrated legacy OOM on this 198833519-byte
source; no legacy OOM was repeated this round. Total focused tests: 22 passed.
All generated CSV/package/scratch/cache data under loader-fix/tmp was removed;
only the small verification logs remain. No files were intentionally created
outside the worktree. Nothing was pushed.

## Diagnostics reporting review follow-up (2026-12-10, mc3)

Addressed the latest review's three findings in one C08 follow-up commit:

- F1: `migration-cli/src/cli.ts` package check now prints the validator's true
  `diagnosticCount`, not the length of its capped sample.
- F2: `docs/reference/amp/cli.md` describes the total, the at-most-500 sample,
  and `diagnosticCount - diagnostics.length` omitted findings for both commands.
- F3: `benchmarkConversion.ts` uses the same total in validation summaries.
  The worker architecture reference documents the count/sample contract too.

Focused verification in this round (Node 25.8.1, no services):

```text
npm test -w @alga-psa/migration-cli -- tests/diagnosticCounts.test.ts
Test Files 1 passed; Tests 2 passed
npm test -w @alga-psa/migration-connectors -- tests/benchmarkConversion.test.ts tests/diagnosticCounts.test.ts
Test Files 2 passed; Tests 6 passed
npm run typecheck -w @alga-psa/migration-cli
npm run typecheck -w @alga-psa/migration-connectors
Both typechecks passed.
```

Tests use `TMPDIR=<worktree>/.verification-mc3/diagnostic-reporting/tmp`.
The two real CLI subprocesses validate a package with 600 findings: exit 2,
`diagnosticCount: 600`, `diagnostics.length: 500`. The benchmark subprocess
reports `invalid (600 rows, 600 diagnostic(s))`. Existing connector count and
benchmark smoke checks also pass. No full suite or CI polling was performed.

The first CLI test attempt exposed a separate pre-existing behavior: immediate
`process.exit()` can truncate large JSON stdout when captured through a pipe
(observed at 65,536 bytes). The test captures to a regular file, where writes
are synchronous. This follow-up does not change CLI process-exit behavior.

### Reconcile the final pipeline evidence

Read `.verification-mc3/revision-a870fc/evidence.log` and its supporting logs;
these are the pipeline's prior run at **a870fc4b06**, not a new runtime run in
this session. They supersede the missing-slot/source-loader notes above and in
T014/T015/T018/T021. The pipeline reported 838 tests passed, zero failures,
both migration-package typechecks, Temporal build/alias checks and handler
imports passing. Selected evidence:

```text
C08 Node v22.23.5; memoryMax 2147483648; cpuMax 200000 100000
sourceBytes 198833519; peakSampledHeapBytes 42232952
rssMaxBytes 297246720; cgroupPeakBytes 1243656192; oom_kill 0
legacy: ERR_WORKER_OUT_OF_MEMORY at the 768 MiB worker ceiling
connectwise/mspmanager/csv: byte-identical records, identities, diagnostics, row counts
scaling: 49576338 / 198833519 source bytes -> 101799600 / 101887488 heap bytes
C09 T018: >250 MiB package, 500001 organizations stored and staged
storage-policy.log: {"maxFileSize":524288000,"oversizedArtifactRejected":true}
upload-session handler: HTTP 413 above storage policy maximum
C10 C10_NATIVE_STAGING_OK: namespace amp-verify-mc3, taskQueue alga-jobs, rows 6
EE_STORED_CSV_PREPARE_OK: namespace amp-source-mc3, files 6, state needs_configuration
C11 C11_WORKER_KILLED: oldPid 86380, signal SIGKILL, committedIdentities 1
apply-history.log: TIMEOUT_TYPE_HEARTBEAT
C11_RESTART_RECOVERY_OK: newPid 86397, attempt 2, identityCount 6
counts: clients 2, contacts 1, tickets 1, comments 1, assets 1; noServerExecution true
CE_PGBOSS_OK: prepare needs_configuration, apply completed, identities 6
ampMigrationPipeline.integration.test.ts: 42 tests passed
```

`native-worker.log:75,163,269` identifies prepare/apply attempts on
`alga-jobs` / `amp-verify-mc3`, with stacks through `logNativeMigration` →
`job-activities` → `invokeHandler` → `executeJobHandler` → `Activity.execute`.
At line 215 the committed-before-kill stack includes the compiled package
`MigrationDomainApplier` and `migrationApplyHandler`. `forwarded-set.log`
contains none of prepare/stage/apply. The pipeline recorded cleanup of its
services, volumes and generated data.

### Plan accounting and remaining boundaries

- C08 steps 1–6 already satisfied: SDK incremental builder/streaming validator,
  streaming CSV engine and per-row connector duplication, removed stopgap,
  convert-stream benchmark, T013/T014. This round fixes the two stale diagnostic
  count readers and CLI docs. Step 7 is evidenced by the prior run above.
- C09 steps 1–4 already satisfied: 5M/entity and 20M/package, unchanged 1 GiB
  format limit, separate 500K export bound, reference tables and T017–T019.
  Step 5 is evidenced by the prior >250 MiB/500001-row and storage-limit run.
- C10 steps 1–5 already satisfied: asset library extraction, worker deps/paths,
  stager/helper relocation with server barrels, native prepare staging and
  inspecting reclaim, stage-handler removal and T021. Step 6 has prior native
  stacks and stored-source preparation evidence above.
- C11 steps 1–5 already satisfied: package apply graph/handler and CE imports,
  native heartbeating activity, interruption retries, four-hour attempts with
  two-minute heartbeat and three attempts, Temporal-only 13-hour workflow
  budget (preserving CE's one-hour expiry), Docker/import guards, T015 and
  lock/cancellation tests. Step 6 has prior SIGKILL/ledger evidence above;
  **UI cancellation NOT VERIFIED - missing provisioned browser slot** and
  remains deferred to browser_check. Cancellation checkpoints were exercised
  by the pipeline's DB/unit tests, not a browser.
- Features/tests implemented flags remain true; updated stale verification
  notes explicitly attribute prior evidence. Architecture docs already list
  native jobs and remaining forwarding. No schema or phase-1 route changes.
- Fresh slot reruns are **NOT VERIFIED - missing provisioned runtime slot**;
  this round changes only reporting, tests and docs and does not repeat the
  pipeline's runtime work. No browser or localhost:3000 access occurred.
- Operator proposals remain skipped: hosted storage/edition/admin-DB settings,
  worker disk-headroom review and Mission Control's storage-path spec fix are
  outside this worktree and require operator approval. Nothing was pushed.

Non-blocking review observations retained for follow-up: MSP Manager CSV feeds
are re-read and its customer metadata indexes grow with row count; ConnectWise
memory measurements do not establish bounded MSP Manager index memory. OData
JSON/XLSX remain whole-file by scope. Production conversion threads currently
sample memory every 10 ms; sampled heap may miss transient allocations, so the
recorded RSS/cgroup measurements are the stronger evidence. No runtime code was
changed for these observations. No containers, databases or files outside this
worktree were created by this round; test scratch directories were cleaned up.


## Merge repair — reconciliation on the native worker (2026-12-10)

The handoff's unresolved merge had already been committed as `b92dd35ffe`
(parents `bcc5c26ce6` and `755920694c`), including literal conflict markers in
three server migration files. There was no MERGE_HEAD and no unmerged index.
This round repairs that committed merge without rewriting previous commits.

- Relocated `reconciliation.ts` and `reconciliationEnrichment.ts` into
  `packages/jobs/src/lib/migrations`; both server files now re-export them.
- Integrated reconciliation into the package planner, preserving its streamed
  ticket/comment history checks. Staged payloads, per-page identity hits and
  enrichment use 500-row pages. Planned outcomes persist in batches; plan counts,
  product warnings and conflict selection use SQL, with bounded samples.
  Tenant matching indexes and compact source-target/tag metadata still reside
  in memory; this is not a claim of constant memory for all matching indexes.
- Ported the incoming planned-conflict/skip guards and enrichment metadata into
  the existing batched, interruptible native domain-applier loop. Ported incoming
  entity appliers while retaining the `assetCreateCore` library import.
- Replaced the three conflicted server files with package re-export barrels.
  No schema migrations, forwarded registrations or phase-1 routes changed.
- Added DB coverage spanning 1,001 organizations and 501 assets: exact
  new/matched/skipped/conflict counts, cross-page asset-tag conflicts, enrichment,
  operator resolution and re-preflight, tenant/job scope and <=500-row reads.

Fresh checks (logs in `.verification-mc3/merge-*.log`):

```text
npm run typecheck -w @alga-psa/jobs: passed
cd ee/temporal-workflows && npm run build:ts: passed
Every tsconfig path alias in the emitted worker was rewritten to a relative import.
Plain Node imports: migrationPrepareHandler, migrationApplyHandler, entityAppliers: passed
migrationPlannerReconciliation + migrationPreflightResolution + migrationEnrichmentApply:
  3 files passed; 13 tests passed
migrationPlannerReconciliation -t 'bounded payload pages':
  1 test passed; 5 deselected (the five passed in the preceding run)
Portability, relocation audit, history paging, apply lock/dispatch, ordered batches:
  6 files passed; 41 tests passed
git diff --check: passed
```

DB tests used `TEST_DB_PORT=5493 TEST_DB_NAME=amp_merge_mc3
TEST_DB_TEMPLATE_CLONE=0`, against private container `amp-merge-pg-mc3`, never
shared Postgres. Run Vitest from `server/` with `--coverage.enabled=false` and
`TMPDIR=<worktree>/.verification-mc3/review-tmp`. The new test's initial fixture
and query-inspection mistakes were corrected before the passing run. The root
cwd invocation found no tests; it is not counted. The container and its database
were removed after verification. No external resources remain from this round.

The one optional headless screen check failed before navigation: Chromium's
MachPortRendezvous `bootstrap_check_in` was denied by the macOS sandbox. No app
page was loaded, no screenshot was produced, and neither port 3103 nor 3000 was
contacted by that browser. **NOT VERIFIED - missing browser execution**;
UI cancellation remains for `browser_check`. No broader browser walkthrough,
CI polling, full suite, push or operator deployment action was performed.

### Approved-plan accounting

C08.1–6, C09.1–4, C10.1–5 and C11.1–5 were already implemented by the previous
cluster commits (`bf691a6c1c`, `999969aa1a`, `0cc4e22f9e`, `478441432e`) and their
follow-ups. This repair completes the outstanding C10/C11 merge integration.
The builder/validator streaming APIs, removed conversion cap, convert-stream
benchmark, 5M/20M row limits, 500K export bound, native prepare/apply registrations
and storage-policy enforcement were rechecked; the removed routes stay removed.
Architecture notes and F042/F043/F046/T015 verification notes are updated.

C08.7/C09.5/C10.6/C11.6 runtime evidence remains the retained run at a870fc4b06,
not a new slot run. Read `.verification-mc3/revision-a870fc/evidence.log`:

```text
C08 sourceBytes=198833519; peakHeap=42232952; RSS=297246720
2 CPU / 2 GiB; legacy ERR_WORKER_OUT_OF_MEMORY at 768 MiB
ConnectWise / MSP Manager / spreadsheet: byte-identical records, identities, diagnostics
C09 >250 MiB package, 500001 organizations stored/staged
storage maxFileSize=524288000; oversizedArtifactRejected=true; upload session HTTP 413
C10 handleMigrationPrepareJob -> executeJobHandler -> Activity.execute
C11 handleMigrationApplyJob -> executeJobHandler -> Activity.execute
namespace=amp-verify-mc3; taskQueue=alga-jobs; no prepare/stage/apply forwarding
SIGKILL PID 86380 after one committed identity; TIMEOUT_TYPE_HEARTBEAT
PID 86397 completed attempt 2; six identities; no duplicates
clients=2; contacts=1; tickets=1; comments=1; assets=1; noServerExecution=true
CE pg-boss prepare=needs_configuration; apply=completed; identities=6
```

Fresh slot large-input, SIGKILL recovery and UI cancellation are **NOT VERIFIED -
missing current-revision slot execution**; retained evidence is explicitly
attributed above. The requested merge-handoff steps 1–5 are complete and verified;
step 6 is a repair commit because the merge itself already exists. Original
cluster ordering is preserved. Operator proposals (hosted env/admin DB values,
disk headroom, Mission Control storage-path spec) remain skipped: outside this
repository and explicitly reserved for the operator. No new plan was written.


## 2026-12-10 — browser-review deployment blocker

Kept the separately reviewed streaming, cancellation, locking and recovery code
unchanged. Addressed all five deployment feedback items in one follow-up commit:

1. `ee/helm/temporal-worker/values.yaml` declares optional `db.adminHost` and
   `db.adminPort`; the deployment emits each variable only when configured.
   No fallback to `db.host`/`db.port`. Missing values preserve
   `MIGRATION_DIRECT_DATABASE_REQUIRED`. Values and chart README explain the
   direct endpoint and application-credential requirement.
2. Appliance worker uses `db.msp.svc.cluster.local:5432`, matching the rendered
   alga-core admin endpoint, while its normal connection remains PgBouncer:6432.
   Repository credential trace: `helm/templates/jobs.yaml` supplies
   `DB_USER_PGBOUNCER=app_user_pgbouncer` and the `DB_PASSWORD_PGBOUNCER` secret;
   `setup/entrypoint.sh` and `ee/setup/entrypoint.sh` run
   `server/setup/create_database.js`. Its `ensureLoginRole` creates a PostgreSQL
   `USER` with that password and `grantServerDatabasePrivileges` grants CONNECT
   and application privileges. The worker uses the same login/password secret
   for its direct lock connection. This confirms repository provisioning;
   live appliance login is NOT VERIFIED - no appliance access in this round.
3. Audited all repository YAML/shell worker launch sites. `docker-compose.ee.yaml`
   and `docker-compose.e2e-emulators.yaml` already set both direct variables.
   The prebuilt EE compose and e2e-ee/e2e-with-worker files define the separate
   workflow-worker, not a Temporal worker, so require no change. The e2e CI job
   starts Temporal through the checked emulator overlay. Added both variables
   to `ee/temporal-workflows/docker-compose.yaml`, the standalone Kubernetes
   deployment, and the chart development/test values. StackGres uses the same
   service at port 5433 for direct PostgreSQL (5432 is pooling), per
   https://stackgres.io/doc/1.4/administration/cluster/connection/dns/ .
4. Added `temporal-worker-direct-database.helm.test.ts` beside the shared-secret
   suite: appliance/core endpoint and bootstrap credential parity; unset and
   partial endpoint omission; example/test values; compose launch sites; and
   the StackGres direct port. The initial run passed 15 and failed two Compose
   reads on js-yaml's unsupported !override/!reset tags. The parser now ignores
   those merge/port tags for these standalone environment checks; rerun passed.
5. Added repository `PR_BODY.md` with Deploy notes requiring hosted
   `nm-kube-config/temporal-worker` direct endpoint values BEFORE release;
   otherwise every hosted import fails at Apply. Retained drain-before-upgrade
   instructions and the storage/edition, disk and Mission Control handoffs.
   Updated the architecture guide and F046/T015 verification notes. Existing
   implemented flags stay true; no new plan or migration was introduced.

Fresh focused validation:

```text
cd ee/temporal-workflows
TEMPORAL_TEST_SKIP_ENV_BOOTSTRAP=1 npm test -- --run \
  src/__tests__/temporal-worker-direct-database.helm.test.ts \
  src/__tests__/temporal-worker-shared-tenant-secrets.helm.test.ts
Test Files  2 passed (2)
Tests       17 passed (17)
Duration    1.22s

git diff --check: passed
```

No browser walkthrough or large-upload/conversion/preflight rerun: the operator
reports those browser scenarios already passed and assigns the remaining
Applying → Cancelled/counts-stop scenario to the pipeline. UI cancellation is
**NOT VERIFIED - missing browser-stage execution**. No UI change needed an
optional headless screen load. No CI monitoring, full suite, push, external PR
edit, hosted/appliance deployment or shared-database change. No disposable
container/database/volume was created. The initial test bootstrap found existing
containers and did not start new ones; the passing rerun disabled that bootstrap.

### Approved-plan accounting (existing implementation preserved)

- C08.1 builder incremental API and streaming hash: already satisfied in
  `packages/migration-sdk/src/builder.ts`.
- C08.2 streaming validator/SQL identities: already satisfied in SDK validator.
- C08.3 streaming CSV, bounded batches, disk references and per-row connector
  transforms: already satisfied in migration-connectors. JSON/XLSX remain
  whole-file per FR17.
- C08.4 stopgap removal: already satisfied; no production references to
  MAX_CONVERTIBLE_SOURCE_BYTES, AMP_CONVERSION_SIZE_EXCEEDED or conversionTooLarge.
  Removed body-carrying routes remain removed.
- C08.5 convert-stream benchmark: already satisfied in benchmarkConversion.ts.
- C08.6 T013/T014: implemented previously; retained fixture/memory evidence below.
- C08.7 fresh large-source slot rerun: skipped under this configuration-only
  follow-up; NOT VERIFIED - missing current-round execution.
- C09.1 5M/20M limits and 1 GiB format ceiling: already satisfied in limits.ts,
  with retained post-streaming measurement below.
- C09.2 export bound: already satisfied, local 500,000-row export constant.
- C09.3 format reference: already satisfied in AMP reference docs.
- C09.4 T017–T019: implemented previously; no test rerun in this round.
- C09.5 slot limits evidence: retained from the prior pipeline; skipped rerun
  per operator instruction, NOT VERIFIED - missing current-round execution.
- C10.1 asset library extraction: already satisfied in assetCreateCore.ts and
  delegating asset actions.
- C10.2 worker dependencies/mappings/portability: already satisfied.
- C10.3 stager relocation and server compatibility barrels: already satisfied.
- C10.4 native prepare/staging and stale inspecting reclaim: already satisfied
  in jobs migrationPrepareHandler; no stage handler/forwarded stage remains.
- C10.5 T021/native-prepare tests: implemented previously; no rerun this round.
- C10.6 native staging slot evidence: retained; NOT VERIFIED - missing
  current-round runtime execution.
- C11.1 package apply graph and CE imports: already satisfied in jobs migrations
  and handlers, server registerAllHandlers/index compatibility callers.
- C11.2 native activity/heartbeat/retry: already satisfied in job-activities.ts.
- C11.3 workflow timeouts and reconciliation: already satisfied; four-hour
  attempts/two-minute heartbeat, 13-hour workflow budget, CE expiry unchanged.
- C11.4 Docker load guards/dispatch/relocation tests: already satisfied.
- C11.5 T015/lock/cancellation integration: implemented and previously verified;
  deployment endpoint tests added in this round without altering apply code.
- C11.6 SIGKILL/native/cancel evidence: retained below. Current-round runtime and
  UI cancellation NOT VERIFIED - missing pipeline/browser execution.
- Per-group docs/flags/scratchpad: already satisfied by prior cluster commits;
  this round updates architecture, F046, T015 and these notes.
- Operator proposals: skipped, explicitly reserved for operator; no external
  configuration, disk review or Mission Control worker-spec edit performed.

Retained evidence, read and attributed rather than claimed as fresh tests:

```text
.verification-mc3/revision-a870fc/evidence.log (a870fc4b06):
C08 sourceBytes=198833519; peakHeapBytes=42232952; RSS=297246720
legacy conversion ERR_WORKER_OUT_OF_MEMORY at 768 MiB
ConnectWise/MSP Manager/spreadsheet records, identities, diagnostics byte-identical
C09 >250 MiB / 500001 organizations stored and staged
storage maximum=524288000; oversized artifact rejected; upload session HTTP 413
C10/C11 handler -> executeJobHandler -> Activity.execute
namespace=amp-verify-mc3; taskQueue=alga-jobs; no server execution
SIGKILL after 1 identity; heartbeat timeout; attempt 2 completed, 6 identities
clients=2; contacts/tickets/comments/assets=1 each; no duplicate writes

.verification-mc3/revision-fe2fc545/ (operator's latest pipeline round):
144 relevant tests passed per card ledger; jobs typecheck/build/imports passed
pipeline.log: T018 stores/stages beyond former size and row caps passed
pipeline-corrected.log: interrupted ledger resume and native apply passed
native namespace=amp-native-mc3-7e47cb6b; taskQueue=alga-jobs
```

## 2026-12-10 — merge origin/main (112 commits)

Merged `origin/main` at `0a9702352e` into the plan branch. This is the requested
merge follow-up, not a reimplementation of the four completed clusters.
Reviewed main's delta since `755920694c` for every relocated migration module,
including non-conflicting files. The merge commit lists every old path and its
ported change or absence of a main delta; the full audit is retained locally in
`.verification-mc3/main-merge/relocation-audit.txt`.

- Ported catalog planning, service-match counts, reservation/version checks and
  blocked-product filtering into the paged package planner. Ported service
  staging, configuration/report types, actor permissions, service/catalog-price
  appliers, immutable book identity, reviewed-publication checks and atomic
  publication into the native jobs graph. Server files remain barrels.
- Relocated the merged MigrationReportService and main's new catalogPricePlan
  and priceBookJobIdentity into jobs. Reconciliation/enrichment, history,
  ledger, apply lock, workspace mappings and the other moved modules have no
  main delta; their existing native implementations remain.
- CSV price books discover their bounded synthetic header union in one pass,
  then replay one source row at a time for products/services/prices. The shared
  engine appends <=500 rows, uses SQLite identities/reference rewrites, and
  counts all diagnostics while sampling 500. This preserves the collecting
  expansion's record/identity/hash/order semantics. Inspection and inferred
  mappings also stream CSV. XLSX/JSON remain whole-file under FR17.
- Main's two price-book interruption tests exposed a missing between-row
  cancellation checkpoint in the initial merge. Ported it for price-book jobs;
  ordinary AMP jobs keep the verified batch checkpoints and interruption logic.
  Main's price-book test cases are unchanged; their historical event-bus helper
  now delegates to the native Temporal helper and asserts no server execution.
- Extracted unchanged getUserWithRoles functions into a database core, keeping
  the original action wrapper. The new transitive portability test and emitted
  worker check reject use-server directives, Next/server-only dependencies and
  server-tree code. Build and both Docker runtime stages import the actual
  price-book planner/appliers/reports/identity resolver and migration handlers.
- Corrected architecture/PR deploy notes: DB_HOST_ADMIN and DB_PORT_ADMIN belong
  under extraEnv in nm-kube-config/temporal-worker/hosted.values.yaml. One hosted
  workflow uses the external chart, which ignores db.adminHost/db.adminPort.
  StackGres 5432 is transaction-mode PgBouncer; 5433 is direct. Deploy the worker
  before the web app. These are instructions for the operator, not deployments.

Fresh validation logs are under `.verification-mc3/main-merge/`:

```text
migration SDK: 10 files / 70 tests passed (includes spec/conformance/limits)
migration connectors: 13 files / 111 tests passed; 1 opt-in memory test skipped
migration CLI: 2 files / 25 tests passed
migration-spec, SDK, connectors, CLI and jobs typechecks: passed
server migration unit suites + relocation audit: 105 files / 613 tests passed
native apply/recovery/product/relocation focused rerun: 5 files / 75 passed
migration portability contract: 5 passed (including transitive price-book graph)
worker native registration + direct-database chart contracts: 18 passed
worker full build: passed, including alias rewrites and email binding checks
plain Node migration imports: 6 entries passed
emitted runtime scan: 669 modules, no Next/server actions/server source
```

The migration-spec workspace has no standalone test script or tests directory;
its typecheck and SDK conformance tests were run. The initial new streaming-test
assertion mistakenly treated lexically sorted diagnostic IDs as numeric order;
it now finds the truncation record by code. The initial connector typecheck
needed `for await` in the retained parity harness after inputs became async
iterable. Both fixes passed. Earlier failing runs remain in the logs, not
counted as passes. The broad unit run preceded the price-book-only cancellation
port; the focused native checks and worker build were rerun afterward.

### Original approved-plan accounting (preserved through the merge)

- C08.1 incremental builder and streaming hashes: already satisfied in SDK.
- C08.2 streaming validation/SQL uniqueness/reference checks: already satisfied;
  main's service/catalog-price checks were merged into that implementation.
- C08.3 streamed CSV/batched rows/disk IDs/per-row transforms: preserved and
  extended to price books in csv/priceBook.ts, convert.ts and engine.ts.
- C08.4 stopgap removal: preserved; removed body-carrying routes stay removed.
- C08.5 convert-stream benchmark: preserved, no new benchmark needed for merge.
- C08.6 T013/T014: existing suites preserved; T013 passes, price-book parity and
  batch/diagnostic/duplicate tests added. T014 opt-in large memory rerun skipped.
- C08.7 slot memory evidence: retained, not rerun per this round's instructions.
- C09.1 5M/entity, 20M/package and unchanged format size: preserved in limits.ts.
- C09.2 500K export bound: preserved in workspaceExport.ts.
- C09.3 AMP limit reference: already satisfied; merge keeps those documents.
- C09.4 T017-T019: validator limit tests and export-bound unit checks pass;
  existing storage DB test remains, large package rerun skipped this round.
- C09.5 slot limits evidence: retained, not rerun per operator instructions.
- C10.1 asset creation library: preserved; main has no change to extract.
- C10.2 worker dependencies/paths: preserved; portability and build guards
  extended to the price-book graph and database role-lookup core.
- C10.3 stager/types relocation: ported main changes into jobs, retaining barrels.
- C10.4 native prepare/staging/reclaim: unchanged; stage job remains removed.
- C10.5 T021/prepare tests: existing coverage retained; server unit suite passes.
- C10.6 native staging slot evidence: retained, fresh slot rerun skipped.
- C11.1 native apply graph/CE caller paths: preserved and extended for main's
  price-book appliers/report/planning/identity code.
- C11.2 native activities/heartbeats/interruption retry: unchanged; contracts pass.
- C11.3 workflow budget/reconciliation: unchanged; recovery unit checks pass.
- C11.4 Docker guards/forwarding/relocation: expanded guards; checks pass.
- C11.5 T015/lock/cancel: original implementation/tests retained; focused lock and
  recovery checks pass; main's price-book cancellation semantics ported.
- C11.6 SIGKILL/browser evidence: retained; no new kill or browser walkthrough.
- Per-group docs/flags/commits: previous cluster commits remain; implemented
  flags stay true, verification notes and PR_BODY/SCRATCHPAD updated in this merge.
- Operator proposals: skipped, explicitly outside this worktree and unapproved.
  No hosted/appliance changes, disk review, Mission Control fix or push.

Retained evidence (not fresh execution), from a870fc4b06 and the operator ledger:

```text
C08 sourceBytes=198833519; peakHeapBytes=42232952; RSS=297246720
legacy ERR_WORKER_OUT_OF_MEMORY at 768 MiB; fixture byte parity passed
C09 >250 MiB / 500001 organizations stored and staged
storage maximum=524288000; oversized artifact rejected; upload session HTTP 413
C10/C11 handler -> executeJobHandler -> Activity.execute
namespace=amp-verify-mc3; taskQueue=alga-jobs; no migration forwarding
SIGKILL after one identity; heartbeat timeout; attempt 2, six identities, no duplicates
c55fdb4ae0 operator browser: 100000-comment import cancelled within 0.5 seconds
at 14650 comments; counts fixed for 25 seconds; 14668 mappings = applied records
```

Fresh large-upload/memory/SIGKILL/browser scenarios are **NOT VERIFIED - missing
current-merge execution**, deliberately not repeated under the operator's
instructions. The operator's completed cancellation scenario supersedes earlier
"missing browser" notes. No browser was driven, no CI was watched, and no full
repository suite was run.

Final price-book DB verification:

```text
TEST_DB_PORT=5493 TEST_DB_NAME=amp_merge_mc3 TEST_DB_TEMPLATE_CLONE=0
DB_HOST_ADMIN=127.0.0.1 DB_PORT_ADMIN=5493
vitest run src/test/integration/ampMigrationPipeline.integration.test.ts
  -t 'price book import' --coverage.enabled=false --maxWorkers=1
Test Files 1 passed; Tests 70 passed / 43 deselected; duration 76.04 seconds
pricebook-integration-verified.log:
  interrupts same-day apply after one row, then discards safely: passed
  re-preflights interrupted two-price Apply, publishes both exactly once: passed
  preflights/publishes through Temporal worker: passed (1579 ms)
  saves actionable stale-review error after worker dispatch: passed (2855 ms)
```

The first retry was accidentally launched before the checkpoint edit was
applied (an edit used server/ as cwd); it therefore repeated the two failures.
The final clean run above loaded the finished code and all 70 scenarios pass.
The price-book tests from main are unchanged; only the shared execution helper
was adapted to the already-native worker architecture. The 43 other pipeline
scenarios were excluded by the test-name filter, not claimed as passes.

The private container `amp-merge-pg-mc3` (pgvector/pgvector:pg16) and its
`amp_merge_mc3` database were stopped/removed after testing. Its test-created
Redis containers and Temporal environments were cleaned by their helper.
TMPDIR pointed inside this worktree. No shared database, app origin, production
service or operator environment was accessed. No external resources remain.
`git diff --check` passes. Merge resolution is complete and ready for the
requested merge commit; no push is performed.


## Review merge-fallout repair — 2026-12-10

This round addresses the two blocking findings on 25f634a570. The implemented
C08–C11 conversion, staging, apply, lock and cancellation paths are unchanged.

- Restored a finite source bound for the two price-book web request routes via
  server/src/lib/migrations/priceBookUploadLimits.ts. The dedicated 64 MiB
  constant covers declared size and actual streamed bytes; it does not restore
  the deleted conversion stopgap or constrain stored AMP packages.
- Kept the recorded S20 authorization gaps visible after the database helper
  extraction. The audits explicitly enter public getUserWithRolesCore exports;
  all four existing pins now name that file. Database infrastructure remains
  opaque to callers, and no runtime authorization or worker dependency changed.
- Documented that large whole-file XLSX/JSON sources can satisfy storage policy
  yet fail with memory_limit. CSV streaming is the measured bounded-memory path.
- Confirmed the already-landed worker chart DB_HOST_ADMIN/DB_PORT_ADMIN settings
  and the appliance direct database endpoint. Hosted values remain operator work.

Fresh verification:

```text
NODE_OPTIONS=--max-old-space-size=12288 node node_modules/typescript/bin/tsc
  --noEmit -p server/tsconfig.json
exit 0; no diagnostics

SKIP_DB_TESTS=1 vitest run (focused files only), --maxWorkers=1
permissionCoverage.contract.test.ts: 4 passed
readAuthorizationCoverage.contract.test.ts: 5 passed
coverageContracts.fixtures.test.ts: 7 passed
priceBookUploadLimits.test.ts: 9 passed (final rerun)
25 distinct tests passed
```

Logs: .verification-mc3/review-fixes/server-typecheck.log,
focused-tests.log and pricebook-tests.log. The first focused run had one test
mock failure (missing convertPriceBookSpreadsheet export); the mock was fixed
and all nine upload cases passed on rerun. Exact-boundary acceptance and
actual-byte refusals run through the real routes and file stream, with parsing
and database dependencies mocked. TMPDIR is inside this worktree, and the
routes removed their temporary files.

Retained runtime evidence re-read from .verification-mc3/test-25f634a570/;
these are prior executions, not fresh passes in this round:

```text
memory.log:
  sourceBytes=49576338 peakSampledHeapBytes=109289624
  sourceBytes=198833519 peakSampledHeapBytes=92761528
  fixed heap assertion <268435456 bytes; T014 passed
  existing ConnectWise/MSP Manager/spreadsheet byte parity: passed
pipeline.log: T018 stores/stages >250 MiB, 500001 organizations: passed
storage-policy.log: maxFileSize=524288000, oversizedArtifactRejected=true
evidence.json: oversized upload-session HTTP status=413
native-worker.log:
  handleMigrationPrepareJob -> executeJobHandler -> Activity.execute
  handleMigrationApplyJob -> executeJobHandler -> Activity.execute
  namespace=amp-verify-mc3, taskQueue=alga-jobs
native-main.log:
  C10_NATIVE_STAGING_OK rows=6
  C11_WORKER_KILLED signal=SIGKILL committedIdentities=1 state=applying
  C11_RESTART_RECOVERY_OK identityCount=6
  clients=2 contacts=1 tickets=1 comments=1 assets=1 noServerExecution=true
  replacement worker attempt=2 after heartbeat timeout
forwarded-set.log: no migration_prepare/migration_stage/migration_apply
```

The operator's completed c55fdb4ae0 browser cancellation remains accepted:
Cancelled within 0.5 seconds at 14650 comments; counts fixed for 25 seconds;
14668 mappings equal applied records. No browser was driven this round (no UI
change), no CI was watched, and no full suite or runtime scenarios were repeated.
Fresh slot/hosted/appliance execution is NOT VERIFIED - missing fresh execution
in this focused repair round; hosted access is unavailable. Prior evidence is
retained per the card ledger, not presented as new execution.

Cleanup remains BLOCKED: removal of the pre-existing ignored directory
server/.ee-combined-migrations-wFOdjM was rejected by the command tool with
"approval request failed", including the explicit escalation request. No
alternative deletion mechanism was used. The reviewer-established local
ampRetiredWorkspaceSurface failure therefore remains possible until the host
removes that directory. This round created no containers, databases, external
files or other resources outside the worktree.


## CI test-portability follow-up — 2026-12-10

Scope: operator's three CI test comments only. Product implementation was not
re-reviewed or changed. Relative to verified 02e3de6599, the only non-test/code
change is the two formatting aliases already committed in c6135191da's worker
tsconfig. The requested main merge is already committed as 25f634a570. C08–C11
feature/test flags remain implemented; no phase-1 routes were restored.

- streamingParity.test.ts resolves fixtures from its own file, matching the
  connector tests. Records, identities, content hashes and diagnostics still
  compare byte for byte; no assertions were weakened.
- Audited tests changed relative to the merge's main parent for cwd-dependent
  reads. Also anchored migrationI18n.test.tsx locale/workspace-map paths and
  ampMigrationPipeline.integration.test.ts's optional packaged planner path to
  their test directories. The latter still resolves to server/node_modules/
  .cache/pricebooks/catalogPricePlan.packaged.mjs. The optional prebuilt-bundle
  mode was not rebuilt; its resolved path was checked for exact equivalence.
- T018 now runs unconditionally in the collected integration suite. With
  AMP_LARGE_PACKAGE_DB_TEST unset it passed in 48.883 seconds, using 410 MB heap;
  total including setup was 77.37 seconds. Node was limited to 2 GiB; private
  Postgres was limited to 2 CPU/2 GiB. It retains 500001 organizations, package
  size >250 MiB and <storage limit, oversized-artifact rejection, exact staged
  count and needs_configuration assertions. No skip-gate exemption added.
- T014 already has a 900-second timeout. The fresh run took 123.700 seconds
  (over sevenfold time allowance) and retained the 768 MiB production thread
  ceiling, clean child NODE_OPTIONS, fixed <256 MiB sampled heap bound at both
  scales and >150 MiB source assertion. No test change was needed. Retained
  two-CPU/two-GiB evidence records RSS 297246720 and cgroup peak 1243656192;
  fresh total RSS is NOT VERIFIED - missing fresh RSS measurement (macOS
  /usr/bin/time -l could not access kern.clockrate in this sandbox).

Fresh commands, all run from server/ with TMPDIR inside this worktree:

```text
SKIP_DB_TESTS=1 npx vitest run ../packages/migration-connectors/tests
14 files / 112 tests passed, no skips; 137.61 seconds
SKIP_DB_TESTS=1 npx vitest run src/test/unit/settings/migrationI18n.test.tsx --coverage.enabled=false
78 tests passed, no skips; 2.69 seconds
```

T018's focused run used vitest.amp-existing.config.ts, -t T018 and an isolated
amp_ci_mc3_test database. Its 112 nonmatching cases were filtered by -t, not
conditionally skipped; the committed T018 has no runtime gate. The complete
pipeline file is separately checked with the normal server Vitest config.
Evidence lives at .verification-mc3/ci-test-portability/. The initial locale
path attempt hit Vite's URL rewrite in jsdom; using node:path with __dirname
fixed it and the entire locale suite passed on rerun.

Browser skipped: no product change since the verified head (except the two
previous tsconfig aliases). No app/browser requests, CI polling, deployment,
push, or operator proposals were executed. Runtime C08–C11 evidence in the
previous round remains retained evidence, not a fresh Temporal/browser pass.

Final affected-suite result (normal server config, no test-name filter):

```text
node ../.verification-mc3/ci-test-portability/run-pipeline-mc3.mjs
  -> vitest run src/test/integration/ampMigrationPipeline.integration.test.ts --coverage.enabled=false
113 passed / 0 skipped; 104.01 seconds total (91.51 seconds tests)
```

303 distinct affected tests passed in this round (112 connector, 78 locale,
113 pipeline). The earlier focused T018 run is not counted twice. The complete
pipeline also exercised its existing native-worker scenarios; this is not a
repeat of the slot SIGKILL/browser verification. git diff --check passed.
amp-ci-pg-mc3 and amp-ci-redis-mc3 were stopped and automatically removed;
the private amp_ci_mc3_test database disappeared with its container. Verified
no amp-ci containers remained. Worktree-owned generated tmp/storage files were
removed; logs retained. No shared database was touched. The pre-existing
server/.ee-combined-migrations-wFOdjM cleanup rejection belongs to the earlier
round; this round did not create or alter that directory.
