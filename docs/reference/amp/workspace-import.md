# Export and import a workspace

A customer workspace administrator opens **Export workspace** in the co-managed workspace and downloads
`workspace-<package-id>.amp`. The download contains records, file contents and explicit exclusions.
Use the AMP CLI to validate and inspect it before transferring it to an installation operator:

```bash
node packages/migration-cli/bin/alga-migrate.mjs validate workspace.amp
node packages/migration-cli/bin/alga-migrate.mjs inspect workspace.amp
```

On the target installation, run from `server` with the installation database-owner configuration:

```bash
npm exec -- tsx --tsconfig ../ee/server/tsconfig.json scripts/import-amp-workspace.ts \
  --package /absolute/workspace.amp \
  --tenant <fresh-UUID> --name 'Restored workspace' --email owner@example.com
```

Repeat the same command, package and UUID to resume after a failure. An existing tenant that belongs
to another package is rejected. The command reports the migration job ID; records and outcomes use
the standard AMP migration tables and identity ledger. Failed record applications can be reviewed in
`migration_record_outcomes`, scoped by the target tenant and job ID.

Review restored records and file associations before activating users. Imported users are inactive;
workflows are paused, appointments/calendar dispatch cancelled, and provider connections require new
authorization. Source sessions, credentials, co-managed relationships and provider bindings are excluded.
Workflow task responses/history are retained as audit evidence rather than executable task-inbox rows.
There is no automatic activation or subscription provisioning.

`FORCE_CAPABILITIES=co-managed:off` disables the co-managed customer export.
It does not disable tenant-owner export or installation-authorized workspace import.
Installation admission still requires database-owner authority.
The retired workspace archive format is rejected; there is no conversion or legacy restore command.

Workspace admission records machine-owned target provenance on the migration job. Editable import
configuration cannot claim the four safety policies or authorize a workspace package in an existing
tenant. The installation operator must use a database-owner connection; customer browser sessions
cannot create target tenants. The package hash and target UUID bind retries to the same workspace.

Inline file and document links are resolved through the new tenant's identity ledger after record
and attachment creation. Unavailable targets become explicit unavailable-content links. The original
package exclusions remain in the job's inspection report. Historical workflow responses can be
exported again without reviving an execution or a task-inbox assignment.

The replacement migration retires the old restore tables irreversibly. It does not read or convert
archives or restore receipts. Ordinary database migration history remains intact.

The existing general AMP export keeps its core-record coverage. Full workspace domains and file bytes
are exposed through the capability-gated customer-admin workspace export and
the tenant-owner Settings export. Both produce AMP 2 packages
through the same writer and are consumed by the same import pipeline.

## Settings > Migrations (all tenants)

The Settings > Migrations surfaces (`/api/documents/uploads` with purpose
`migration-source`, `/api/migrations/jobs`, `/api/migrations/export`) apply to **all tenants
regardless of co-managed capability**. They require only a signed-in user with `import_export:manage` and never
consult the co-managed capability, so `FORCE_CAPABILITIES=co-managed:off` does not change them.

Source files are uploaded in chunks and a `migration_prepare` job converts, validates and stages
them in the background, so a refusal that used to be an upload response is now a state on the job:

| Action | Result |
| --- | --- |
| Create a job from a file not ending in `.amp` for source type `amp` | `400 {"error":"AMP_NOT_SQLITE"}`. The code name is historical; it means "not an `.amp` file". No job is created. |
| Upload an AMP 1 bare SQLite file renamed `.amp` | The job fails with `failure_code` `unsupported_format`: the prepare job recognises the SQLite header and refuses before validation. The detail view says the older AMP 1.x format is no longer supported and to export again as AMP 2. No AMP 1 conversion exists. |
| Upload a ZIP whose manifest declares an AMP 1.x version | The job ends `rejected` with an `AMP_UNSUPPORTED_VERSION` finding persisted on it; AMP `2.0.x` through `2.4.x` are accepted. |
| Create an upload session or a job without `import_export:manage` | `403` (`FORBIDDEN` from the upload API, `IMPORT_EXPORT_PERMISSION_DENIED` from the job endpoint) |
| A file type that is not a migration source (`.csv`, `.xlsx`, `.json`, `.amp`) | `415 {"error":{"code":"UPLOAD_TYPE_NOT_ALLOWED"}}` when the session is created, before any byte is sent. |
| `GET /api/migrations/export` (tenant export) | `200` `application/vnd.alga.amp+zip`, an AMP 2.0 ZIP named `alga-export-<package-id>.amp`, with `x-amp-package-id` and `x-amp-row-counts` headers. It is streamed from private temporary disk and deleted when the download ends. |

**Deployment prerequisite.** In Enterprise the `migration_prepare` job runs in the Temporal
worker, which reads the uploaded sources and writes the converted package with *its own*
storage configuration. A worker without `STORAGE_DEFAULT_PROVIDER` (plus `EDITION=enterprise`
and the `STORAGE_S3_*` values for s3) looks in an empty local directory and every import ends
`failed` / `source_missing`, with the store it looked in named in the failure details. See
[temporal-worker-job-execution.md](../../architecture/temporal-worker-job-execution.md#a-native-job-that-touches-tenant-files-needs-storage-env).

The upload and job-creation behaviours are pinned by
`server/src/test/integration/documentUploadSessions.integration.test.ts` and
`server/src/test/unit/migrations/migrationJobCreationRoute.test.ts`; the job's own states by
`server/src/test/unit/migrations/migrationPrepareHandler.test.ts`.

## Tenant data export (Settings > Import/Export > Exports)

Any tenant admin with `import_export:manage` can export the tenant's own data from
**Settings > Import/Export > Exports**, in both editions. The export runs as a background
`tenant_export` job on the edition-aware runner (pg-boss on Community, forwarded from Temporal on
Enterprise), so it survives the admin leaving the page.

**Billing data.** The tenant-owner profile carries the billing domain AMP 2.3/2.4
publishes — contracts, contract lines with their service configuration, invoices
with charges, quotes with items, the tax and service-price catalogs, and
commercial time records with their billing fields. The co-managed
customer-admin export reads none of it and declares no exclusion for it: its
record content and its declared exclusions stay exactly what they were.
Ordinary partial imports report supported billing payloads as carried, not
applied; this is not a complete tenant transfer. Installation workspace import
refuses billing payloads before creating a tenant. In partial imports, a deferred edge into the billing domain
(`time_records.contract_line_package_record_id`,
`time_records.tax_rate_package_record_id`) is left empty rather than failing the
import.

**Profile.** The export uses the **tenant-owner** profile of `WorkspaceExportProfile`
(`server/src/lib/migrations/workspaceExport.ts`). It reads the same ~100-entity workspace catalog as
the co-managed customer-admin export, but without the co-managed admission boundary: private, draft
and unclassified documents and their bytes travel, unclassified folder rules travel (their kind
namespaced as `native:<entity_type>`, which the importer restores), and no
msp_private redaction is applied to conversation attachments — the exporting tenant owns the
conversation store it reads, so its own `organization_private` thread files travel, and the package
says so: the statement about MSP-private stores is replaced by one about the stores, authorizations
and provider state of *another* tenant, which stay out. The credential vault, provider tokens
and sessions are excluded by construction and declared as a `secret` exclusion. Billing-generated
and commercially linked documents (an invoice PDF is regenerated from the invoice record) stay out
and are declared as a `commercial` exclusion. The co-managed profile keeps its previous behaviour
exactly.

**Artifacts.** One repeatable-read snapshot feeds every requested format, so the counts in both
artifacts always agree:

| Format | Artifact | Contents |
| --- | --- | --- |
| `amp` | `alga-export-<package-id>.amp` | A conforming AMP 2 package, validated with the SDK validator before the job completes. |
| `csv` | `alga-export-<package-id>-csv.zip` | One `<entity>.csv` per non-empty entity (UTF-8 with BOM, RFC 4180, ISO-8601 timestamps, a `<reference>_name` column beside each reference), one per non-empty auxiliary table (`custom_field_values.csv`, `package_diagnostics.csv`), `manifest.json`, `exclusions.csv`, `README.txt`, and with files included `attachments.csv` plus the bytes under `files/`. |

Stored artifacts are product output, not tenant content: their file-store rows carry an
`alga_artifact` marker, the `files` entity of a later export withholds them and declares how many
(`PRODUCT_ARTIFACTS`), and the estimate does not count their bytes. Without that, each export would
embed the ones before it.

The marker also keeps these files out of generic download, stream, seekable-input,
metadata and delete APIs. Export downloads go through the export route, which checks
internal-user permission, tenant, same origin and expiry, binds the stored file to the
export job and format, and writes an audit record before returning bytes. Even a user
who knows the underlying file ID must use that route. Retention has a separate cleanup
path; it does not publish a document-deletion event.

Text cells beginning with `=`, `+`, `-`, `@`, a tab or a carriage return are prefixed with an
apostrophe, so no spreadsheet executes exported text. Numbers the writer formats itself — a
minor-unit money column and the decimal column beside it — are written as numbers, negative amounts
included. Entry names under `files/` are reduced to a sanitised basename and de-duplicated.

**Limits.** The dialog estimates record counts and file bytes before anything runs and names any AMP
limit the tenant would exceed (`packages/migration-spec/src/limits.ts`), measured against the lower
of the AMP package limit and the storage provider's own per-file ceiling
(`STORAGE_LOCAL_MAX_FILE_SIZE` / `STORAGE_S3_MAX_FILE_SIZE`) — the artifact has to be storable, not
only conforming. An over-limit file total can be worked around by exporting records only, which
declares a files-not-requested exclusion. An individual attachment over `attachmentBytes` is not one
of those limits: the exporter leaves that one file out, declares it, and carries on, so the dialog
states it as a notice and still includes files. A limit hit mid-run fails the job with a message
naming the limit and the entity. Start remains disabled until an estimate succeeds
and the selected file mode fits. Turn files off only when the estimate offers a
records-only export; that cannot resolve a record-count overage. Reopen the dialog
to retry a failed estimate.

Core organizations, locations, contacts, tickets, comments and assets are read
sequentially in keyset pages of at most 1,000 rows within the same snapshot. They
share the workspace exporter's 500,000-row per-entity budget, report cumulative
progress, and check cancellation before and after each database read. A source
that grows beyond the estimate fails with the named limit instead of emitting a
partial package. This bounds query batches and row counts, not total process heap.

**Exclusions on the screen.** `exclusions.detail` in the package stays English: it is package
content, covered by `content_sha256`. The export job row additionally stores a code and its values
per statement, so the Exports screen renders the same statement from
`importExport.export.exclusionDetails.*` in the admin's language and collapses repeated statements
with a count.

**Failures on the screen.** A failed export row stores a safe fallback in `error`
and the failure as `error_code` plus `error_values` — an AMP limit with its
entity, an artifact over the storage ceiling with both sizes, or either recovery verdict. The
Exports screen renders it from `importExport.export.failures.*`, so a failure reads in the same
language as the rest of the screen. Unrecognised failures use a generic localized
sentence. Technical diagnostics go to worker logs with the export job ID, not the
screen or action response; legacy unknown messages are also redacted on reads.
Unknown list, detail, estimate, start and cancel errors use the translated action
fallback, including unmasked network errors. Recognized failures still give
specific localized recovery copy, and masked server errors retain their support
reference.

**Storage, download and retention.** Artifacts are stored under the tenant's own storage prefix as
file-store objects with no `documents` row, so they never appear in a document list. They are served
only by `GET /api/migrations/exports/<exportJobId>/download?artifact=amp|csv`, which re-checks
`import_export:manage`, the internal user type, the session tenant, the export state and the expiry
at download time, requires a same-origin request, and streams the bytes under
`Cache-Control: no-store`, `nosniff` and a sandbox CSP. Every download writes a
`tenant_export_downloads` row. Artifacts expire 7 days after completion; the
`tenant-export-retention` maintenance job deletes the bytes and marks the export `expired`, keeping
who ran it and what it contained, including each artifact's size and digest. The stored `expired`
state means the bytes are gone, so a row whose deletion failed stays `completed` and is
swept again — the download route refuses anything past `expires_at` meanwhile. Settings derives
download availability and the displayed expiry from that timestamp, even while the view stays open.
An expired export offers **Run again** before the sweep; the detail view only says bytes were deleted
after the stored state confirms it. Download failures (including revoked permission, expired exports
and missing artifacts) appear as localized messages in Settings without replacing the page with JSON.

Settings downloads use a hidden sandboxed frame with a random `downloadRequest` UUID. Success
remains an attachment streamed directly by the browser, without a client-side Blob or a second
preflight/audit request. Error responses send a small message to the installation origin using a
nonce-authorized script, with no same-origin sandbox privilege. Settings accepts it only from the
request's frame and matching UUID, and translates an allowlisted error code. Requests without this
UI parameter retain JSON errors. A mid-stream connection failure is reported by the browser's
download manager; a Settings error message is not a receipt that any bytes were saved.

Each upload
uses a durable file-upload session: its storage path is recorded **before** the provider writes
bytes, and its export inventory is committed in the same transaction that releases upload
recovery ownership. A crash before that commit leaves the session responsible for cleanup,
even if there is no file metadata row. A
failed or cancelled export keeps that record: the bytes its worker never got to delete are swept on
the next retention pass (there is no expiry to wait for, and nothing can download them), and the
list is cleared once they are provably gone. Retention includes suspended tenants and also
finds artifacts omitted by older workers using their server-written `external_files.metadata`
export marker and job ID, scoped to the tenant. Failed deletions remain eligible for retry;
already-expired history is also checked for omitted files. Artifact deletion
goes through `StorageService.deleteSystemArtifact(tenant, …)`, which takes its tenant as an argument
rather than inheriting one (the maintenance fan-out calls its handlers with no tenant in async
context, and a `file_stores` read without one cannot resolve a row at all); an export artifact is
not a document, so no `DOCUMENT_DELETED` event is published for it, just as none is published when
it is written.

**One at a time.** `tenant_export_jobs` carries a partial unique index on `(tenant)` over the
`queued` and `running` states, so starting an export is the slot claim and a second concurrent start
is refused by the database. A cancel request is honoured at entity and file boundaries and deletes
partial artifacts; an export whose worker died is reconciled to `failed` on the next list or detail
read or retention pass, which frees the slot even if nobody opens the history. A live export touches its row every minute, so a long write is not
mistaken for a dead worker, and a worker whose row was ended under it deletes its own artifacts
rather than leaving bytes retention would never sweep.

## Developer validation

The workspace suite requires a migrated, disposable database named `amp_*_test`. The setup below
applies the checkout's CE and EE migrations without seeds, so it creates schema and migration
metadata only. Pick a new database name and confirm it does not exist first: the test database helper
drops and recreates the exact `TEST_DB_NAME` it receives. Do not point it at a database containing
tenant data. The suite then creates synthetic tenants and uses a private in-memory object provider;
it never starts the application.

```bash
export AMP_TEST_DB=amp_workspace_validation_test
# Use the port of your local Postgres (5432 by default; some review environments use 5472).
export DB_HOST=127.0.0.1 DB_PORT=5432 DB_USER_ADMIN=postgres
export PGPASSWORD="$(cat secrets/postgres_password)"

# Empty output means this isolated target name is available.
psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER_ADMIN" -d postgres -Atc \
  "select datname from pg_database where datname='$AMP_TEST_DB'"

# The EE files overlay same-named CE files before any migration is applied.
mkdir -p server/.ee-combined-migrations-amp
cp -a server/migrations/. server/.ee-combined-migrations-amp/
cp -a ee/server/migrations/. server/.ee-combined-migrations-amp/
(
  cd server
  TEST_DB_NAME="$AMP_TEST_DB" \
  TEST_MIGRATIONS_DIR="$PWD/.ee-combined-migrations-amp" \
  npx tsx -e "import { createTestDbConnection } from './test-utils/dbConfig.ts'; void (async () => { const db = await createTestDbConnection({ runSeeds: false }); await db.destroy(); })();"
)

# Schema-only bootstrap must not create any tenants.
test "$(psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER_ADMIN" -d "$AMP_TEST_DB" -Atc \
  "select count(*) from tenants")" = 0

(
  cd server
  AMP_WORKSPACE_TEST_DATABASE="$AMP_TEST_DB" \
  AMP_WORKSPACE_TEST_EXPORT_PACKAGE=/tmp/amp-workspace-cli.amp \
  npx vitest run --config vitest.amp-workspace.config.ts
)

node packages/migration-cli/bin/alga-migrate.mjs validate /tmp/amp-workspace-cli.amp
node packages/migration-cli/bin/alga-migrate.mjs inspect /tmp/amp-workspace-cli.amp
(
  cd server
  npm exec -- tsx --tsconfig ../ee/server/tsconfig.json scripts/import-amp-workspace.ts --help
)
```

For a standalone restore check after the workspace suite, choose another fresh tenant UUID and run
the documented importer with the same package. Query the newly created tenant's `documents` and
`external_files` rows, then read the corresponding storage objects and compare their hashes with the
known fixture payloads. CLI validation verifies the package attachment digests. Set
`STORAGE_LOCAL_BASE_PATH` to a temporary directory for this check. The
workspace integration test checks both record restore and byte equality via an isolated in-memory
provider; the CLI check exercises the installation entry point against persistent local storage.

Example standalone CLI/file-byte check (run only after confirming the target UUID is absent):

```bash
export AMP_TARGET_TENANT=8a8f60a6-e4c0-4650-9bb2-235b8c30e44f
export AMP_STORAGE=/tmp/amp-workspace-cli-storage
(
  cd server
  NODE_ENV=development DB_HOST="$DB_HOST" DB_PORT="$DB_PORT" DB_USER_ADMIN="$DB_USER_ADMIN" \
  DB_PASSWORD_ADMIN="$(cat ../secrets/postgres_password)" DB_NAME_SERVER="$AMP_TEST_DB" \
  STORAGE_DEFAULT_PROVIDER=local STORAGE_LOCAL_BASE_PATH="$AMP_STORAGE" \
  npm exec -- tsx --tsconfig ../ee/server/tsconfig.json scripts/import-amp-workspace.ts \
    --package /tmp/amp-workspace-cli.amp --tenant "$AMP_TARGET_TENANT" \
    --name 'AMP CLI verification' --email amp-cli@example.invalid
)

document_path=$(psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER_ADMIN" -d "$AMP_TEST_DB" -Atc \
  "select f.storage_path from documents d join external_files f on f.tenant=d.tenant and f.file_id=d.file_id where d.tenant='$AMP_TARGET_TENANT' and d.document_name='Runbook'")
conversation_path=$(psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER_ADMIN" -d "$AMP_TEST_DB" -Atc \
  "select f.storage_path from documents d join external_files f on f.tenant=d.tenant and f.file_id=d.file_id where d.tenant='$AMP_TARGET_TENANT' and d.document_name='conversation.txt'")
expected=$(printf 'workspace document bytes\0' | sha256sum | cut -d' ' -f1)
document_sha=$(sha256sum "$AMP_STORAGE/$document_path" | cut -d' ' -f1)
conversation_sha=$(sha256sum "$AMP_STORAGE/$conversation_path" | cut -d' ' -f1)
test "$document_sha" = "$expected"
test "$(printf 'conversation bytes' | sha256sum | cut -d' ' -f1)" = "$conversation_sha"
```

After validation, remove the disposable database and temporary migration directory:

```bash
psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER_ADMIN" -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE \"$AMP_TEST_DB\""
node -e "require('node:fs').rmSync('server/.ee-combined-migrations-amp', { recursive: true, force: true })"
```

The ordinary AMP pipeline suite recreates its own named test database. Run the Temporal case in a
separate process with real Redis enabled: its fixture starts a disposable Redis container. The
other cases use the standard never-connecting Redis stub. This avoids both the stub's missing
stream methods and the event-bus singleton retaining configuration from earlier tests.

```bash
TEST_DB_NAME=amp_pipeline_test npx vitest run --config vitest.amp-existing.config.ts \
  --testNamePattern='^(?!.*persists typed custom asset fields).*'
TEST_DB_NAME=amp_temporal_test REAL_REDIS=1 npx vitest run --config vitest.amp-existing.config.ts \
  --testNamePattern='persists typed custom asset fields'
```

These two pipeline databases are recreated by the runner. Use only new `amp_*_test` names that have
been confirmed absent from the PostgreSQL instance; never use a database with tenant data.

Fresh import targets use the native tenant dispatch suspension (`suspended_at`, reason
`amp_workspace_review`) from creation onward. Job dispatch and tenant maintenance exclude them;
storage recovery/retention remains enabled as housekeeping. Completion does not release this gate.
After reviewing records, users, workflows and new connections, an installation operator can release
this specific suspension through the existing `resumeTenant` mechanism. No import command activates
users or clears another suspension reason.


## Full tenant transfer status and operator handoff

**Full Alga-to-Alga tenant transfer is not yet supported by this release.** A
valid downloaded AMP file is not proof that the destination can restore its
financial state. The tenant-owner package now declares a financial-history
exclusion: detailed billing configuration, transaction metadata and provider
state are not fully included. AMP 2.4 carries payment, credit, allocation and
transaction records, but that transport does not implement restoration. Workspace admission refuses populated billing tables
before tenant creation, and preflight and worker apply repeat the check. Ordinary
partial imports retain their carried outcomes; these are not transfer success.

Deployment model (self-hosted or hosted) is independent of Community/Enterprise
edition and of co-management. Settings export and its permissions work for ordinary
tenants in either model. The current browser upload prepares a partial import in
its existing tenant; it cannot authorize a fresh tenant or manufacture provenance.
Do not put database-owner credentials in a browser or edit uploaded policy flags.

For a supported **partial workspace** migration, the source administrator downloads
and retains the actual Settings AMP artifact and its SHA-256, then securely hands
it to an authorized destination installation operator. On hosted installations the
hosting operator performs this handoff; on self-hosted installations the installation
administrator does so. Verify the file hash, validate/inspect using the CLI above,
review exclusions, select an unused tenant UUID, and run the installation command
with server-side database-owner configuration and access to destination storage.
The job creates a suspended tenant and stores its digest-bound provenance. Do not
point it at an existing unrelated tenant. Credentials never travel with the package.

Retain the original package and target UUID for recovery; repeat those exact inputs
after repairing storage or worker availability. A different package must use a fresh
target. For a version refusal, upgrade the destination reader; never change the
manifest version. For a billing refusal, keep the source intact and wait for a
release implementing financial restoration and balance reconciliation. Removing
billing rows to pass validation cannot produce a complete tenant transfer.

No direction has been proved in this card's current environment: no disposable
runtime, real storage or job runners were provisioned, and no browser flow was run.
The database suite uses mocked attachment storage and is not a substitute for those
proofs. Full-transfer admission through uploaded-source preparation, worker billing
appliers, balance reconciliation and reviewed activation remain outstanding.

Before enabling transfer, independently record self-hosted → hosted and hosted →
self-hosted versions, package hash/ID, export and import job IDs, source/destination
counts and relationships, attachment hashes, all financial totals and balances,
exclusions, interruption/resume outcomes and the authorized activation review. Include
co-management off, unauthorized user, nonempty target, wrong-package resume and
cross-tenant isolation. The pipeline owns the full browser walkthrough; this card
permits at most one headless screen load and forbids localhost:3000.

## Read-only transfer preflight (AMP 2.4)

An installation operator can inspect the actual downloaded package before
provisioning a destination. From the server's normal TypeScript script runner,
invoke `server/scripts/import-amp-workspace.ts` with:

```text
--check-transfer --package /path/to/downloaded.amp --tenant <fresh UUID>
```

Use the destination's existing server-side database configuration. Do not send
owner credentials to a browser. On hosted installations, hand the downloaded
package and its SHA-256 to the authorized installation operator; tenant-admin
permission alone does not authorize database-owner provisioning. The same
operator check applies on self-hosted installations; CE/EE is product edition,
not proof of either deployment model or of transfer capability.

This command only reads package/schema/target state. Its JSON report contains
the package SHA-256, producer/format version, row counts, reader version range,
limits, exclusion count/sample, unavailable native fields/domains, unsupported
billing entities and recovery instructions. Exit 2 means blocked. Uploaded
capability flags are informational and cannot enable a server capability.
An existing target is only recognized as a resume when the server-owned job
policies and original package digest match. Preparation and staging now reject
a different package before overwriting that digest or deleting prior staging.

**This is not a transfer execution or activation command.** Full billing apply,
financial/count/relationship/hash reconciliation and authorized activation are
not implemented. The report consequently blocks full transfer even when the
package has no billing rows; an empty or older package does not prove zero
balances. Keep the source and downloaded package, upgrade to a release that
implements the missing capabilities, and re-run preflight. Do not remove
financial rows/exclusions, forge target policies, relabel the format version or
reuse an unrelated tenant to bypass a refusal.

### Evidence from the 2026-12-16 implementation round

The focused database tests used a fresh `pgvector/pgvector:pg16` container
`amp-transfer-pg-mc4` and database `amp_transfer_mc4_test`, with all CE migrations.
Synthetic source data covered one billing profile, invoice, payment,
transaction, credit, allocation and invoice/time link. It asserted invoice
total 10500, applied credit 1000, completed payment 3500 and outstanding 6000
USD minor units; remaining credit was 1500. It checked tenant isolation,
co-managed exclusion, omitted provider metadata and refusal of fractional
minor units. This is source-to-package proof with a stub file provider, not
source-to-destination restoration. Local test reports are under
`test-results/amp-transfer-mc4/`.

Self-hosted → hosted: **unverified**. Hosted → self-hosted: **unverified**.
There are no directional Settings downloads, export/import job IDs, restored
counts, destination attachment hashes or financial reconciliation receipts.
No app runtime, actual storage/job-runner transfer or browser walkthrough was
run. These gaps remain F079–F086 acceptance requirements.

The full workspace DB suite passed 17 tests after isolating two tests that
shared mutable package/target fixtures. It also exposed an unresolved dispatch
gap: the legacy asset assignment path attempted `ASSET_CHECKED_OUT` and
`ASSET_ASSIGNED` publication. The test publisher rejected those calls, while
after-commit handling swallowed the errors. This is additional evidence that
inactive users and tenant suspension do not yet prove F084's no-dispatch gate.
