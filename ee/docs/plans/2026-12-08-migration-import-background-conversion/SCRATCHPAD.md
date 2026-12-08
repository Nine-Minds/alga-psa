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
