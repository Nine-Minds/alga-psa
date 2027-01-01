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
npm exec -- tsx --tsconfig tsconfig.json scripts/import-amp-workspace.ts \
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
An admin who is signed in to an existing new tenant can restore a tenant-owner export into it without an
operator; that is a separate admission with its own rules, described in
[Import a full export into a new tenant](#import-a-full-export-into-a-new-tenant-from-settings).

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
| Upload a ZIP whose manifest declares an AMP 1.x version | The job ends `rejected` with an `AMP_UNSUPPORTED_VERSION` finding persisted on it; AMP `2.0.x` through `2.20.x` are accepted. |
| Create an upload session or a job without `import_export:manage` | `403` (`FORBIDDEN` from the upload API, `IMPORT_EXPORT_PERMISSION_DENIED` from the job endpoint) |
| A file type that is not a migration source (`.csv`, `.xlsx`, `.json`, `.amp`) | `415 {"error":{"code":"UPLOAD_TYPE_NOT_ALLOWED"}}` when the session is created, before any byte is sent. |
| `GET /api/migrations/export` (tenant export) | `200` `application/vnd.alga.amp+zip`, an AMP ZIP (2.13, or the higher minor its data needs) named `alga-export-<package-id>.amp`, with `x-amp-package-id` and `x-amp-row-counts` headers. It is streamed from private temporary disk and deleted when the download ends. |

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
`tenant_export` job, so it survives the admin leaving the page. There is one implementation,
`handleTenantExportJob` in `@alga-psa/jobs`, registered twice: Enterprise runs it in the Temporal
worker, natively (it is not forwarded to a web pod); Community has no Temporal and runs it under
pg-boss inside the server process. The worker reads and writes tenant files with its own storage
configuration, exactly as the import handlers do (see the storage note above).

**Where the time goes.** Rows are read through one repeatable-read snapshot and held in memory
until every requested format is written. Writing the package's rows to its staging database
yields between batches; hashing, compressing and validating the package happen in the migration
conversion thread, so the host keeps answering its heartbeat and health checks. With a 2 CPU /
2 GiB process the longest pause measured on a 420,000-record tenant was 3.5 s.

**Memory.** Before reading any row, the export asks the database how large the snapshot is and
reserves that much of a per-process budget: half the heap, or `TENANT_EXPORT_MEMORY_MB` when set.
Exports that fit together run together; one that does not fit next to running ones waits; one that
would not fit alone fails at once with `TOO_LARGE`, which the Exports screen states with the memory
it needs and the memory available. Measured in a 2 GiB container (heap limit 1,048 MB, budget
524 MB): a 241,509-record tenant (~820 bytes of text per record) completed with a 674 MB peak
RSS; a ~890,000-record tenant was refused in 3 s; the same tenant with the guard disabled took
the process down with a heap out-of-memory error. The practical ceiling at the default budget is
therefore about 250,000 records of that size; raise the process memory and
`TENANT_EXPORT_MEMORY_MB` together for larger tenants. Reading in batches would remove the ceiling
(see the plan's scratchpad). Only the audit log is read that way so far.

**Audit log.** `audit_entries` is not held in memory and not part of the estimate above. After all other records are
known, the export reads `audit_logs` in pages of 2,000 in the same snapshot, filters each entry and writes it to a private
temporary file, from which both formats are written (`auditEntries.ts`). So it answers to the 5,000,000 records the
format allows per type, not to the 500,000 an export holds in memory. Measured on a laptop with a Postgres beside it
and a heap limit of 1,024 MB, with 300,000 entries that travel and 300,000 that are held back, ~760 bytes each: both
formats in 30 s, of which 17 s for the package and 3 s for the CSV bundle. The heap peaked at 176 MB, against 147 MB
for the same tenant without them. The process peaked at 831 MB resident, because SQLite and the file cache work on the
package outside the heap. The package was 315 MB and the ZIP 243 MB: files over the compression limit are stored as they
are. The storage limit per file, 500 MiB by default, applies to both. An import takes about 6 ms per entry
(20,000 in 125 s), so 300,000 take about half an hour.

**Invoice PDFs.** An export with files holds a PDF for every finalized invoice and credit note; a draft gets none.
The stored PDF travels unchanged where one can be confirmed as the issued one. A copy the client can see always counts,
and so does the file an invoice email job recorded as attached to an email that went out. Any other copy may show the
draft, so it counts only when it was made after the last `invoice_finalized` audit entry or, for invoices without one,
after the day of finalizing; in doubt it travels as an ordinary file and the invoice gets a rendered PDF.

Until August 2026 an invoice PDF was stored as a file without a document. The export finds those too: an emailed one by
the record of its email job, any other by its name, `<invoice number>.pdf` under `pdfs/<tenant>/`. It attaches the one it
takes to the invoice (`invoice-pdf-stored:<invoice id>`), so an import files it there. Invoices sent from the invoice
dialog in that time left no record of the file, so those PDFs follow the rule for any other copy.

A PDF rendered for an export exists only in that export: it is named
`Invoice_<number>_rendered-for-export_<date>.pdf`, it is not filed with the invoice, and it never replaces an issued
one. Rendering starts after the snapshot is closed. What cannot be rendered is listed on the finished export and never
fails it. An export without files, and the co-managed export, render nothing.

| Setting | Default | Meaning |
| --- | --- | --- |
| `TENANT_EXPORT_PDF_CONCURRENCY` | 2 (1 to 4) | PDFs one server process renders at once, for all exports together |
| `TENANT_EXPORT_PDF_MINUTES` | 60 | How long one export may render. Invoices left over are listed without a PDF; 0 renders none |

The browser runs in the server process. In Enterprise the worker has none, so it asks a server for ten invoices at a time
(`tenant-export-invoice-pdfs`) and takes the PDFs over from storage. Set the concurrency on the server and the minutes
where the export runs: the worker in Enterprise, the server in Community. With an older server or without one, the export
still completes and lists the invoices without a PDF. Measured on a laptop at the default concurrency: 45 one-page
invoices, about 42 KB each, exported in both formats in less than 15 s.

**A lost or redeployed worker.** In Enterprise the activity heartbeats every 30 seconds
(two-minute heartbeat timeout, two-hour start-to-close, three attempts). When a worker dies or
is redeployed mid-export, Temporal starts the next attempt, which deletes everything the first
attempt stored and starts over from a new snapshot. Each attempt carries a number on the export
row, and the row only accepts writes from the current one, so a worker that was cut off rather than
killed can neither record a second artifact nor end its successor. Cancelling the export (from the
Exports screen, or the workflow in Temporal) ends the export: its files are deleted and it is
recorded as cancelled. In Community, a server that dies under an export leaves it to recovery,
which marks it failed after 20 minutes without progress; the admin runs it again.

**Billing data.** The tenant-owner profile carries the billing domain of AMP 2.7 and the
vendors, stock, orders, materials and layouts of AMP 2.8 and the buckets, prepaid blocks, usage totals, discounts and
special tax rules of AMP 2.9, the contract templates and line presets of AMP 2.11, the marketplace pricing of AMP 2.12 and the audit log of AMP 2.13 — contracts, contract lines with their service configuration, invoices
with charges, quotes with items, the tax and service-price catalogs, and
commercial time records, payments, credits and transaction history. The co-managed
customer-admin export reads none of it and declares no exclusion for it: its
record content and its declared exclusions stay exactly what they were.
Ordinary partial imports report supported billing payloads as carried, not
applied; this is not a complete tenant transfer. To restore billing, import the package into a new tenant or use the operator's transfer procedure, both below. In partial imports, a deferred edge into the billing domain
(`time_records.contract_line_package_record_id`,
`time_records.tax_rate_package_record_id`) is left empty rather than failing the
import.

**Profile.** The export uses the **tenant-owner** profile of `WorkspaceExportProfile`
(`packages/jobs/src/lib/migrations/workspaceExport.ts`). It reads the same ~100-entity workspace catalog as
the co-managed customer-admin export, but without the co-managed admission boundary: private, draft
and unclassified documents and their bytes travel, unclassified folder rules travel (their kind
namespaced as `native:<entity_type>`, which the importer restores), and no
msp_private redaction is applied to conversation attachments — the exporting tenant owns the
conversation store it reads, so its own `organization_private` thread files travel, and the package
says so: the statement about MSP-private stores is replaced by one about the stores, authorizations
and provider state of *another* tenant, which stay out. The credential vault, provider tokens
and sessions are excluded by construction and declared as a `secret` exclusion. Stored invoice and
quote PDFs, signed quote copies and contract files travel with their bytes and stay linked to their
invoice, quote or contract; only the note of which template and language rendered a PDF stays
behind. `services` holds services and products, with their prices, SKU, barcode, manufacturer and
license terms. Documents linked to a product or a sales order travel, and so does a picture kept for a
quote. A document link whose record was deleted at the source is dropped without a
statement. So is the id of a deleted record that vendors, stock, orders, materials or layouts still
hold, for example the material behind a stock movement, and the ones buckets, discounts and quantity changes hold: the
worker log counts them. A layout assignment of a deleted client is left out whole, because nothing uses it any more. So is
the assignment of a discount or of portal access when one of its sides is gone, and the dated prices, quantity changes and
usage of a contract, contract line or client assignment that was deleted. One that an invoice was made from, or an amount
that lost only its price configuration, is declared instead (`PARENT_UNAVAILABLE`). The co-managed profile still leaves out every billing
document, product detail and everything AMP 2.8 to 2.13 added, the tax provider settings of AMP 2.16, and the signed quote content of AMP 2.18.

**Record details.** AMP 2.10 adds the fields that clients, locations, contacts, tickets, comments, assets, projects,
boards and the other carried records were missing, and tags, tag display rules, invoice custom fields and attribute
definitions. The named values of a ticket (`attributes`) and of a client (`properties`) travel as `custom_field_values`.
Only the tenant-owner profile writes any of this. A tag on a record that is deleted or not carried is left out.

**Signed quotes.** AMP 2.18 carries what a client was shown when accepting or rejecting a quote. Export and import check it
against the hash made at signing. The destination points it at its own records and files and hashes it again, so its hash
differs from the original; keep the package if you need the original. Damaged or oversized content, and content naming a
record that stays behind, blocks the transfer. Decisions from packages before 2.18 arrive without signed content.

**Final periods of ended contracts.** AMP 2.20 carries `client_contracts.arrears_hold_through`, and held, released and
left-unbilled periods travel with their state and reason. A package older than 2.20 does not say which final periods of
ended contracts were already owed, so none is billed by itself: when the import makes contracts active again (the
admin's confirmation, or the operator's activation), every restored assignment that has ended by that day gets the day
as its cutoff, and its final arrears periods are held for release under Billing > Invoicing. A destination older than
2.20 refuses a package that holds an assignment with an end date.

**What the audit log holds.** AMP 2.13 adds the log of recorded changes: when, who, what was done and to which record.
An entry stays in when its record or its author was deleted, with the original ids. Entries about credentials, passwords,
tokens and sign-in attempts never travel, and neither do technical ones. The finished export names the groups it held
back with their numbers. The [dictionary](data-dictionary.md#audit-log-amp-213) lists what travels. To add an
operation, review what it stores and name its fields in `auditEntryPolicy.ts`. `auditEntryWriters.test.ts` reads the
source for new ones and fails until somebody decides. `ticket_audit_logs` travel as `work_activity`, and quotes, prepaid
hours and stock have histories of their own. `extension_audit_logs` stay out.

An export can carry only what was written down. These changes are not in the audit log today:

- roles, permissions and who has which role
- creating, deactivating and deleting users
- creating and editing invoices in the app (changes through the API are recorded)
- payments, refunds and applied credits (a reversed payment in connection with accounting, the expiry and the transfer
  of credit are recorded)
- creating, editing, ending and deleting contracts and their lines (automatic renewals are recorded)
- creating, editing, merging and deleting clients and their billing settings (the tax-exempt switch, and what a workflow
  did to a client, are recorded)
- tax rates, tax regions and number sequences

**Artifacts.** One repeatable-read snapshot feeds every requested format, so the counts in both
artifacts always agree:

| Format | Artifact | Contents |
| --- | --- | --- |
| `amp` | `alga-export-<package-id>.amp` | A conforming AMP 2 package, validated with the SDK validator before the job completes. |
| `csv` | `alga-export-<package-id>-csv.zip` | One `<entity>.csv` per non-empty entity (UTF-8 with BOM, RFC 4180, ISO-8601 timestamps, a `<reference>_name` column beside each reference), one per non-empty auxiliary table (`custom_field_values.csv`, `package_diagnostics.csv`), `manifest.json`, `exclusions.csv`, `README.txt`, and with files included `attachments.csv` plus the bytes under `files/`. `invoices.csv` then names the PDF of each finalized invoice in `pdf_path`, says in `pdf_origin` whether it is `stored`, `rendered_for_export` or `none`, and dates a rendered one in `pdf_rendered_at`. `protected_files.csv` lists the files of named ticket conversations, with their bytes under `protected-files/`. |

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

**Export files are not documents.** A stored export, a migration source and a converted
migration package live in the same file store as documents. They are marked when written, and
every path that serves file bytes — document view, preview and thumbnail, share links, video
thumbnails, mail attachments and inline images — refuses a marked file, as does creating a
document from one or copying one into a document. File-store ids of export artifacts are never
sent to the browser; the download route takes the export and the format.

**Files of named ticket conversations.** An export with files carries the published files of named
ticket conversations as `protected_files` (AMP 2.14); staged, prepared, discarded and purged files are
not included. Deleting a message deletes its files, so they are not included either. The conversations and their messages are not carried, and an import holds these files
back: it stages none of their bytes and creates no file, document, association or message for them.
The review, the import report and the export's "what an import would restore" list them
(`PROTECTED_FILES_HELD_BACK`). The files remain readable in the package and its CSV bundle. A
records-only export declares that they exist. The co-managed download neither carries nor mentions
them. A destination older than AMP 2.14 refuses a package that holds them.

**Who may read a document.** Documents and folders keep their audience. `client_visible` says whether clients see
one. Sharing with the client's own IT travels as `audience` (AMP 2.15), and a destination older than that refuses a
package that holds one. A package without the field, as every older one, restores what `client_visible` says: visible to
clients, or private to the workspace. An unknown audience makes the package invalid, and an audience that contradicts
`client_visible` takes the narrower of the two.

**Quote line descriptions.** A quote line keeps its description text, and whether that text was edited for the quote
(`quote_items.catalog_description_edited`, AMP 2.17). A package older than 2.17, or one without the column, restores
every line as not edited: the column is left to the destination's default, `false`, never `NULL`. A destination
older than 2.17 refuses a package that holds an edited line.

**Tax provider settings.** The workspace's tax provider and default tax code, each client's choice (including `none`),
the provider of each invoice and each service's tax code travel (AMP 2.16). A destination older than that refuses a
package that holds any of them. A package without a workspace default leaves the destination's own as it is. Provider
credentials are never exported: connect the provider again at the destination. The provider's documents, queued
operations and line results stay at the source, because they describe documents in the source's account with the
provider and repeating them could commit or void those. The export declares them when there are any, and a transfer
can accept that. An imported invoice keeps its `tax_provider` and has no document record.

**Field limits.** A ticket description, comment or other authored body travels up to the 4 MiB
content limit; any other text field up to 64 KiB. A value past its limit is shortened, recorded
as a package diagnostic, and listed on the export's exclusions (`TEXT_SHORTENED`). A SQL `DATE`
column is exported as its calendar day whatever time zone the process runs in.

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
  npm exec -- tsx --tsconfig tsconfig.json scripts/import-amp-workspace.ts --help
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
  npm exec -- tsx --tsconfig tsconfig.json scripts/import-amp-workspace.ts \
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
Only the admitted transfer apply attempt can bypass the dispatch gate.
Use the reviewed activation command below for transfers.

## Import a full export into a new tenant from Settings

An admin of tenant A exports on **Settings > Import/Export > Exports** (AMP, with files). An admin of
tenant B, which exists already and is new, uploads that `.amp` on **Settings > Import/Export > Imports**,
reads the review, starts the import and confirms the result. No command line, no database-owner access,
and no tenant is created. It runs on the same stager, ledger, appliers, reconciliation and
`migration_apply` job as every other AMP import.

**Who.** An internal user who holds `import_export:manage` and may also create and update users
(`user:create`, `user:update`) and roles (`security_settings:create`, `security_settings:update`), because
the package creates both. The check is made from the session when the import is started, resumed and
confirmed, and again by the worker before it writes. The target is always the session's tenant.

**States.** `tenantImportStage.ts` derives what the screens show from the job row and its reports.

| On the screen | Job | What it means |
| --- | --- | --- |
| Checking | `uploaded` to `inspecting` | `migration_prepare` validates the package and compares it with the tenant. |
| Ready to review | `transfer_review` | Nothing is staged. The review waits for the admin. |
| Workspace in use | `transfer_review` | The tenant holds work of its own; the review names it. **Check again** repeats the check. |
| Cannot be imported | `blocked` | The package is damaged or does not add up, the tenant is on hold, or it already received records from the same source; the review says which. **Check again** repeats the check once the hold is over. |
| Importing | `uploaded` to `applying` | Started. The tenant is held from the first write on. |
| Stopped | `failed`, `cancelled`, `blocked`, or no progress for two minutes between staging and applying | **Resume** continues with the same package; nothing is imported twice. The tenant is held only once everything the apply needs is stored, so a held import can always be resumed. The screen says why it stopped, how many records of each type are not imported yet, and names the first five of each type with the reason; the worker's own error text is folded away for support (`tenantImportStop.ts`). |
| Waiting for you to confirm | `completed` | Everything is restored and reconciled; the tenant is still held. |
| Imported in part, Imported | `completed` | Confirmed. In part when anything was left behind. |

**What the new tenant may hold.** Everything that creating a tenant and onboarding write, and any users,
teams, clients, contacts, services, products, vendors, stock locations and document layouts made during setup. Refused, with the records named: the tenant's own
tickets, projects, time entries, calendar entries, interactions, appointments, meetings, assets, documents
(other than logos and avatars), knowledge articles, contracts, invoices, quotes, payments, credits, usage,
prepaid hours, price books, custom payment terms, opportunities, sales and purchase orders, vendor bills,
stock movements, stock counts, vendor returns, marketing campaigns and service requests. `tenantImportFreshness.ts` holds the decision for
every table an import writes to, and `tenantImportFreshness.test.ts` fails when a new one has none. The
check runs for the review, when the import is started, and once more under the tenant's advisory lock (the
one the operator command takes) right before the first write. AlgaDesk tenants are refused.

**What does not travel never blocks it.** The review lists every omission the package declares, billing
first and unreadable files by name. Where the records of a type arrive and only details of them stay behind,
such as the calendar of a calendar entry, it says so and names the details. The admin accepts the list
before starting. Who accepted it, when, and the list itself are stored in the admission
(`migration_jobs.target_policies`) and repeated in the `transfer` report. Such an import is always called
partial, also after it is confirmed. The same list says what arrives, but not as it was (`changedOnArrival` in
`transferBlockers.ts`), so that nothing fires because of an import. An export of such records is shown as
restorable in part, for the same reason:

| Records | After the import |
| --- | --- |
| Tickets with an unfinished SLA clock | The clock is paused, from the time of the import. A ticket that was paused at the source keeps its own pause time. Finished clocks are copied as they were. |
| Calendar entries | Cancelled, and no longer recurring |
| Appointments | Cancelled |
| Meetings | Ended, without a link to join |
| Checklist rules, asset maintenance rules, time period rules, marketplace renewal rules | Switched off |
| Workflow tasks and their history | Kept in the audit log only |
| Audit log entries | Kept as history of the exported workspace, with the original time, name and ids |
| Ticket comments scheduled for later | Cancelled (listed as a detail of the comments) |

Nothing resumes the SLA clocks in bulk. One runs again when its ticket is moved to a status that does not pause the
SLA, or when the ticket stops waiting for the client, as long as nothing else keeps it paused. In Enterprise this
starts a new workflow for a ticket that has none (`TemporalSlaBackend.ts`). The result gives the number of paused
tickets under what to do next.

Due dates travel, and a daily scan (`dateTriggerScanHandler`) starts workflows from the dates of open tickets and
other records. Imported workflows arrive paused, so none of them starts. A workflow that was active in the new
tenant before the import is not paused: the review names each one that starts from a date (`review.reminders`), so
that the admin can pause it before confirming.

All time periods and time sheets travel, also those without a time entry. A calendar entry keeps its link to a
ticket or project task; a link to an interaction, appointment request or opportunity step stays behind and is
listed as a detail of the calendar entries.

An export made without files can be imported the same way. The operator
command keeps its stricter rule, below.

**How packaged records meet the ones that are there** (`apply/seededRowMatching.ts`):

| Records | Rule |
| --- | --- |
| People | Matched by email within the same user type. The existing account keeps its fields, password, activity and roles. Everybody else arrives inactive. |
| Roles | Matched by name and side (staff or client portal). A matched role takes the packaged permissions; the staff Admin role and the roles of the importing admin only gain. |
| Permissions | Only those this installation already has. Others, grants that do not fit a role's side, and assignments to matched people are set aside and counted in the result. So are versions of a workflow that is already here, and labor cost rates of a person who has their own. |
| Boards, statuses, priorities, categories, tax regions and rates, service types, asset types, default folders and similar settings | Matched by name or code; the rest are created. Case does not matter, unless the package has the exact spelling too: of "High" and "high", the one spelled as it is here is matched and the other is created. The same holds for roles. A new status takes the next free position on its board. |
| What a matched board, status, priority, category, service type or interaction type is set to | Becomes the source's, because restored records rely on it. The position, the default board and the default status of each board stay as they are here; the source's default is used where there is none. |
| Tags | Matched by text and record type, and take the source's colors. Display rules are matched by tag, record type and audience. |
| Invoice custom fields, attribute definitions | Matched by name, and take the source's settings. |
| What a matched tax rate was set up with: parts, holidays, thresholds and the parts of a combined rate | The rate that is here receives the source's. One that is the same is not added twice; one the admin added stays. |
| Discounts | Kept beside the ones that are here. The review lists equal names as possible duplicates. |
| Rate tiers of a matched product | Replaced by the source's, like its prices. |
| Billing defaults, tax source, number sequences | Replaced by the source's. |
| Time periods, time sheets | A period is matched by its dates, a sheet by person and period. A matched sheet keeps its status; when the package has another one, the result says so. |
| Tickets | Keep their number. When a ticket made here during the import has it, the restored one gets the next free number. |
| Projects | The same as tickets. |
| Asset prefix of a client | Left off when a client here uses it already. |
| Document folders | Belong to the same record as at the source. A folder whose record is not in the package is left out. In a package that does not name the records, folders with the same path become one, with the narrowest audience among them: hidden from clients unless all of them were visible. |
| Marketplace pricing policies | Kept beside the ones that are here. When a policy here has the same key, the restored one gets a numbered key (`standard-2`). The review lists both cases as possible duplicates. |
| Marketplace pricing of a matched product | Taken from the source whole, like its prices, when the package has marketplace pricing at all. An active rule the product had here is switched off, also when the source has none for it. A wholesale offer it was linked to here is unlinked, because with two offers a rule that names none cannot tell which cost to use, and the charge is held back. Nothing is deleted. With the admin's consent (below), and the result names the product. |
| Wholesale offers and costs entered by hand or from a file | An offer is matched by its key, with the admin's consent (below), and takes the packaged values. The key of a typed-in offer holds its vendor, so it matches only when the vendor does. A cost is matched by its offer, source and content, so the same price list is not added twice, before or after the import. Other active costs that a matched offer had here become `superseded`, and the result names the offer. |
| Vendors, stock locations | Matched by name, with the admin's consent (below). The row takes the packaged values, because restored orders and stock hang on it. |
| Products | Matched by SKU or barcode, of which a tenant has one each, with the admin's consent (below). Of two products here that share a code with the packaged one, the one of the same name is matched, then the one with the SKU. The row takes the packaged values, also the empty ones. Its prices, default rates, vendor prices, stock settings, kit components and empty stock levels are replaced by the source's: a price typed during setup is dated that day and would otherwise be the one that is billed. The other product here keeps everything but the code it shares. |
| Default stock location, default invoice and quote layout | The source's wins. The one that was here stays as an ordinary one. |
| Invoice and quote layouts | Kept beside the ones that are here. The layout the workspace uses, and the one a client uses, become the source's. |
| Clients, contacts, teams, services | Never matched. The review warns about equal names. A client whose name is taken gets "(imported)" after it; a contact email that is taken here is left off the imported contact. |

**Nothing is replaced without consent.** Products, vendors, stock locations and wholesale offers are records somebody
made, and a tenant can have only one of each. `tenantImportReplacements.ts` pairs them with the packaged ones. The review
lists every pair by both names, says what gets replaced, and lists apart the products that only lose their SKU or barcode
and those whose own marketplace rules are switched off or whose own offers are unlinked.
**Start the import** needs a checkbox of its own for this list, and the server refuses a start without it
(`NOT_ACCEPTED`). To keep a record, the admin renames the vendor or location, or changes the codes of the product or
deletes it, and selects **Check again**. Deactivating is not enough: an inactive record still holds its name or code.
An offer from a price list cannot be kept: its key comes from the list and cannot be changed.

The agreed list is stored in the admission (`target_policies.transfer.replaces`). It is compared with the staged
records under the tenant's lock right before the first write. A pair that is not on it, or a product that
got marketplace pricing of its own since, withdraws the start: nothing is imported, and the review is shown again with the
new list. The appliers write over the records on the list and no others.
One that is made or renamed into the way while the import runs makes its packaged record fail as a duplicate; the
import stops, and goes on once the record is renamed.

Renumbered tickets and projects (old and new number), folders left out, renamed clients, dropped contact emails and
asset prefixes, and time sheets that kept another status are listed in the result under **Changed to fit this workspace**. Clients, locations, contacts, assets and
comments keep the date they were created.

A record is matched only to a row that was there when the import started (`transfer_baseline` report),
never to another record of the package.

**One source, one import.** The ledger identifies a record by its source (`alga:<source tenant>`), not by the
job that brought it. A tenant that already received records from the source of a package, in a full or a
partial import, cannot take a full import from it, even after those records were deleted: the ledger would
skip them and the result could never match the package. The review says so (`SOURCE_ALREADY_IMPORTED`), and it
is checked again under the lock before the tenant is held. Use another new tenant.

**While it runs** the tenant is suspended with reason `amp_tenant_import`: no email, scheduled job, API key
or webhook runs for it, and only the admitted `migration_apply` passes the dispatch gates (see
[What the hold stops](#what-the-hold-stops)). Everyone signed
in sees a banner. Records somebody makes meanwhile are kept and listed in the result; they do not prevent
the confirmation. No other import can be started until this one is confirmed,
including price books and CSV imports of clients or contacts. Imports that were waiting to be prepared when
the hold began are withdrawn: a reviewed package reads as on hold, and any other upload has to be made again.
A partial import that was queued goes back to ready and can be run after the hold; running a ready import or
price book during the hold is refused (`TENANT_IMPORT_ACTIVE`) and leaves it as it was.
The same goes for connecting to Snipe-IT, for counting, starting or retrying a pull, and for a new export.
A pull that was under way when the hold began ends as failed and can be tried again afterwards; an export that
had not started ends as failed and names the import. A new action that schedules a background job for the tenant
writes its row through `unlessHeld` (`tenantHold.ts`).

<a id="what-the-hold-stops"></a>**What the hold stops.** Rows marked * apply to every suspended tenant, the others to a full import only.

| Path | During the hold | Afterwards |
| --- | --- | --- |
| Outbound webhooks * | Dropped, without a delivery record. The **Send test** button is refused. | Not sent later. |
| Inbound webhooks * | Answered `503` with `Retry-After: 3600`; nothing is stored. A replay or test is recorded as failed. | The sender's retry is accepted. |
| Email sent for the tenant *, including appointment mail that falls back to the platform's provider | Dropped. | Not sent later. |
| Mobile push, Teams activity notices, ticket cards in chat channels * | Not sent. The notification in the app stays. | Not sent later. |
| Pushes to Google and Outlook calendars * | Skipped; the link to the external event is kept. | Sent with the next change of the entry, or with **Sync** on the calendar connection. An event whose entry was deleted meanwhile stays in the external calendar. |
| Resetting an RMM alert when its ticket closes * | Skipped; the alert stays open here. | Reset it in the RMM. |
| Auto-pay | No charge and no payment request; the run fails. | The hourly reconcile starts it again. |
| Workflow actions | The step fails before anything is claimed or done. | Start the run again. |
| A workflow scheduled for one time | Skipped. | The confirmation marks a start that came due as failed and says why. Later ones run. |
| Jobs a person starts (invoice email or ZIP, article import, sending a report now) | Refused, not reported as done. | Start it again. |
| Recurring schedules | Each run is skipped. | The next run is on time. |

Password resets, invitations and the platform's own mail are still sent. Email that arrives still becomes
tickets, payment callbacks are still recorded, and SLA timers go on: these stay inside the tenant.

**Confirming** compares every record the package carried once more (counts, amounts, links, file hashes).
A difference refuses the confirmation and names the first record that differs. Then the suspension is lifted, contract assignments that were active
at the source become active, and an `activation` report records who confirmed. Still off, on purpose:
imported people, imported workflows, connections, automatic invoicing, and everything in the table above.
The screen says what to do about each.
An imported internal user cannot be activated while somebody is active under the same email in another
tenant of the installation. An active user takes a license as usual.

**Stock, orders and materials.** They are restored as history: the import writes the rows and nothing else.
No stock movement, reservation, invoice, purchase order email, alert or workflow event is made because of
them. Open purchase orders, transfers on their way and running stock counts arrive in the state they had.
The daily low-stock alert looks at current levels, so it can report restored stock after the confirmation.
Beside the comparison of every row, `apply/reconcileCommerce.ts` adds up both sides and fails on a difference:

- moved quantity per product, movement type and pair of locations; on hand, reserved and held per level;
  serialized items per product, location and state
- ordered and received quantity and value per purchase order and currency, and its landed costs
- vendor bills per currency and status, and the lines of each bill
- ordered, fulfilled and invoiced quantity and value per sales order
- materials billed and not billed per currency, and how many name an invoice

The result shows them under **Stock, orders and materials**. A level that already disagreed with its movement
history at the source is copied as it is and counted there (`levelsOffLedger`); **Rebuild stock caches** in
Inventory > Stock corrects it. Three links stay behind and are declared as details: from a movement to the
check-out or loan that caused it, and from a return to the custody record of the asset.

**Hours, usage and discounts of contracts.** They are restored the same way: no block is issued, no usage billed and no
charge made because of them, and a scheduled block purchase arrives scheduled. It is listed for billing on
its date, as it would have been at the source. `apply/reconcileContractUsage.ts` adds up both sides and fails on a
difference:

- minutes used, over and rolled over per bucket
- prepaid minutes bought and left per client and status, and block purchases per contract line and status
- usage totals per contract line, service and state, and discounts per kind

The result shows them under **Included and prepaid hours, usage and discounts**. A bucket period that its time and usage
entries do not add up to is copied as it is and counted there (`periodsOffHistory`). `calculateBucketUsageRecord` finds
them with the calculation the product itself uses, without writing. A past period stays as it was copied: an entry that
changes later only adds or takes away its own minutes. The current period of each bucket is calculated again from its
entries every night once the tenant is active (`reconcile-bucket-usage`), so its minutes and overage can change then.

**Contract templates and presets.** They arrive in the state they had: published, draft or archived. A contract still
names the template it was made from, and a new contract made from a restored template gets the same lines, prices, hours
and discounts as at the source. A template or preset of the same name that was here before is kept beside the restored one.
The review and the result list them, and nothing is merged. A contract whose template was deleted arrives without the
link; only the worker log of the export counts those.

The result counts them under **Contract templates and presets**: templates per state, presets, and contracts that name a template. It
also counts what was already unfinished at the source and is copied as it is:

- currencies of a template in which a required amount is missing (`incompleteCurrencies`). The contract wizard asks for it.
- default discounts for a line or a service that is gone (`brokenDiscounts`). Correct them in the template. The product
  makes no contract from a template with a discount for a missing line.

A price in a second currency that matches no amount of its template cannot be restored. The export leaves it out and
names it (`contract_template_prices`), unless its service or bucket was deleted: then it had no effect any more.

**Marketplace pricing (Enterprise).** Policies with their versions, the rules of products and contracts, quantity links,
price calculations, published prices, closed issues and the costs and margins kept with finalized invoices are
restored. So are wholesale offers and costs that were typed in or came from a file. The import publishes no price and changes no quantity.

Connections to a provider are not restored, so a rule or quantity link that needs an offer or subscription of a
provider cannot work yet. That includes one that names no offer and takes its cost from the provider's offer its product
is linked to. A fixed price needs no cost and stays on. The others arrive switched off, and `metadata.held_by_import`
keeps the state they had and the name of what they wait for. Nothing links them again by itself. After connecting the
provider, the admin sets the offer or subscription again on the product or contract item. Until then no charge is held
back because of them. Renewal rules arrive switched off too, because an active one sends reminders.

These stay behind, and the review and the result name them with their number:

- quantity links that take their quantity from a subscription, with their issues, and the log of the quantity
  changes they made. The database takes no such link without its subscription. What was billed travels.
- prices calculated from the costs of a connected provider, and what was published from them. The price itself is a
  service price or a contract price, and travels.
- costs entered by hand or from a file for an offer of a connected provider
- issues that are still open. The checks run again here.
- the costs and margins of an invoice that is not finalized. They are collected again when it is.
- renewal rules for one connection, subscription or provider offer

The result counts what was restored under **Marketplace pricing** and names the offers and subscriptions that rules
wait for. A rule that was off or ended at the source is not counted as waiting. Records that contradicted each other at
the source are copied as they are and counted (`disagreements`): a published price that names another calculation than
its own, or an invoice with another number of cost lines than it says.

An installation without the marketplace record types, such as Community, imports everything else and names these records
as not carried, with their number.

Packages before 2.9 do not say which purchase brought the prepaid hours of a contract, and the database takes no such
block without one. The import keeps the balance and adds a finished purchase with the block's own numbers.

Packages before 2.10 have no record details and no tags. Such fields keep the default of this installation, and the
review lists what the export left out. Export again with a current version to bring them. The same goes for contract
templates and presets in packages before 2.11, for marketplace pricing in packages before 2.12, and for
the audit log in packages before 2.13.

There is no undo. A tenant whose import is given up on stays held until somebody resumes and confirms it.

The package is treated as hostile input: `tenantImport.db.test.ts` covers a package that names another
tenant, a reserved role, unknown permissions, staff rights for portal users, and the importing admin's own
account, next to the whole round for tenants created by both editions.

## Transfer an Alga tenant with billing, as the installation operator

This is the procedure for a destination that does not exist yet. For one that does, see
[Import a full export into a new tenant](#import-a-full-export-into-a-new-tenant-from-settings).

The two installations can use different editions. Hosting describes who
operates the destination. The deployed reader, schema, private storage and job
runner determine compatibility. Tenant-owner export and authorized admission
work with co-management disabled. The destination is always created as the
AlgaPSA product, even when the source tenant uses AlgaDesk. Keep the source available and prevent
additional source writes during final cutover. The package is a snapshot and
does not carry subsequent changes.

1. On the source, a user with `import_export:manage` opens **Settings >
   Import/Export > Exports**. Request **AMP** with **Include files**, wait for
   completion and download before expiry. Keep the export job ID, SHA-256,
   package ID, snapshot window, counts and exclusions. CSV and records-only
   archives cannot restore a tenant.
2. For **self-hosted → hosted**, arrange a migration with the hosted operator.
   For **hosted → self-hosted**, the receiving installation administrator
   performs the same checks locally. Confirm authorization for the source and
   the destination organization through an independent channel. Supply the
   original download securely and confirm its digest against the source.
   The package contains private business data. Avoid public links.
3. Where a receiving account exists, use **Settings > Import/Export > Imports**
   to upload the AMP through the chunked uploader. Background preparation
   validates the stored file and leaves it for review; do not start it there. Give
   the operator the receiving tenant UUID, import job UUID and original digest. The
   account is only a holding location. No domain records are applied there unless its
   admin starts the import. Without an account, use the secure file handoff. (Jobs from
   earlier releases stopped with `transfer_handoff`; the command accepts them too.)
   The archive that job retains is the whole source tenant, so it is served
   only to an internal user who still holds `import_export:manage`, every read
   of it is audited, and the maintenance sweep deletes the archive itself once
   the source retention window closes — the installation path reads the
   operator's own copy, never that row.
4. The installation database owner selects a new, unused tenant UUID. Configure
   the destination database, provider and job runner on the server. Confirm
   that the migration worker uses the same database and storage. Never put
   installation credentials in the UI, a ticket, or the package.

Run from `server` with the destination installation's configuration. Set
`AMP_FILE`, `TARGET`, `SHA256`, `NAME` and `EMAIL` to the reviewed values.
For the uploaded source replace `--package "$AMP_FILE"` in both commands
with `--upload-tenant "$RECEIVING_TENANT" --upload-job "$UPLOAD_JOB"`.

```bash
npm exec -- tsx --tsconfig tsconfig.json scripts/import-amp-workspace.ts \
  --check-transfer --tenant "$TARGET" --package "$AMP_FILE"

npm exec -- tsx --tsconfig tsconfig.json scripts/import-amp-workspace.ts \
  --transfer --tenant "$TARGET" --package "$AMP_FILE" --sha256 "$SHA256" \
  --name "$NAME" --email "$EMAIL"
```

Review the first report before running the second command. If its `notCarried`
list is not empty, add `--accept-not-carried` once the source tenant agrees to it. Exit 2 means
blocked. Check the version pair, limits, package counts, staged counts
(including direct attachment files and associations), exclusions and domain
diagnostics. Only the Alga tenant-owner profile of AMP 2.7 to 2.20 from
`alga-export` 1.0.0 with files and complete financial tables is eligible.
A package older than 2.17 is checked against the tables and columns of its own version.
Package claims grant no authority. Versions 2.0–2.3 remain readable for
compatible legacy operations. Upgrade an older destination or re-export from
a compatible source. Never edit the manifest, strip records or remove exclusions.

Expected exclusions cover the credential vault, provider state, cross-tenant
stores, generated export or migration artifacts and roles managed by the system
(`managed-roles-excluded`), the audit entries that were held back
(`audit-entries-withheld:…`), and the statements about invoice PDFs
(`invoice-pdfs-rendered`, `invoice-pdf-missing:…`). A destination that predates
these two refuses them: upgrade it first. A managed role, such as the co-managed Seat
Technician, belongs to the feature that created it: the destination reserves its
name and creates it when that feature is set up. Its permissions and assignments
stay out with it; the people who held it travel, inactive and without that role.
A role that only shares the reserved name is refused as `TRANSFER_ROLE_RESERVED`;
rename it at the source. Deleted files are omitted.
Missing bytes for a live reference block transfer. Sessions, secrets, payment provider tokens and accounting
bindings must be re-established independently. Billing and file exclusions
block transfer. Besides nonstandard recurring schedules, the writer declares each of these that holds rows:

- prices waiting in a price book import nobody finished. They stay behind for good: apply or discard the price book at
  the source, or import its file again at the destination
- marketplace pricing records that need a connected provider or are not finished: the list under
  **Marketplace pricing (Enterprise)** above. Before the export, close open issues and finalize or delete draft invoices
  that have marketplace items.
- prices of a contract template in a second currency that match no amount of the template

A 2.7 package can also declare the
product catalog, documents linked to a product, materials, sales orders, layouts, purchasing and stock, and a 2.7 or 2.8
package contract buckets, prepaid block schedules, usage totals, discounts, special tax rules, external tax and portal
access to billing profiles, any package before 2.11 contract templates and line presets, and any package before 2.12
marketplace pricing: export again with a current version instead.

The same holds for a column of a restored billing record that AMP has no field
for: the worker log of the export names it. This is the online
refund a payment, credit or invoice belongs to. That link stays behind for
good: it is state of the payment provider. `uncarriedRecords.ts` and
`workspaceTableCoverage.ts` are the list, and `workspaceTableCoverage.test.ts`
fails when a table is added to the product without a decision about it. Remove the data at the source, or use a
release that supports it.
For missing references or file bytes, repair the source and export again.

**Data that stays at the source.** Some business records outside billing have no
AMP entity: opportunities, project and ticket templates, recurring tickets,
watchers, surveys, service requests, canned responses,
asset assignments and check-outs, software licenses,
scheduled reports and others. Ticket comments and time
entries are restored, but not which time was logged with which comment. Some
fields of restored records have none either, such as a client's automatic
invoicing, the holder of an asset, or the ticket another one was merged into.
A quote linked to an opportunity travels without that link.

Most of these areas are planned (`ee/plans/2026-12-22-full-tenant-import/plan.md`). Five stay at the source for good
and are listed with their reason (`STAY_BEHIND_REASONS`):

| Area | Why |
| --- | --- |
| Webhooks | They hold signing secrets, which never leave a workspace. |
| Installed extensions and their data | An extension is installed in each workspace separately, and its data belongs to that installation. |
| Monitoring alerts, alert rules and maintenance windows | Alerts and their rules belong to a monitoring connection, which is made again in each workspace. Maintenance windows only silence these alerts. |
| Email sender addresses and their routing | An address is verified for one workspace, and the routing depends on the verified addresses. |
| Log of past report runs | It only records past runs. |

Each area or field that holds data is listed on the finished export, in
`exclusions.csv`, and in the report's `notCarried` list. These do not block. The
transfer stops with `TRANSFER_NOT_CARRIED`, before a destination exists, until the
operator repeats it with `--accept-not-carried`. Agree the list with the source
tenant first. The accepted list is repeated in the `transfer` report and in the
activation result. The destination decides which omissions can be accepted; a
package cannot extend that list.

Checklist rules are restored disabled. Where `notCarried` names their conditions,
set the conditions again before enabling a rule. Automatic invoicing is always off
on restored clients: note at the source which clients use it, and turn it on again
after activation.

Logs, queues, sessions, connections to other systems and personal display
preferences are not business records and are not listed one by one.

For a limit failure, use a compatible installation with sufficient capacity.

### Monitor, resume and activate

Record the target migration job and runner IDs. The second command provisions a
suspended tenant and queues `migration_apply`. Check `migration_jobs`,
`migration_record_outcomes` and `migration_reports` scoped to that target and
migration job. A queued job needs an available worker. Check pg-boss or
Temporal delivery and storage access before retrying. For a failed attempt,
repair the reported cause and repeat the transfer command with the **same**
file, digest and UUID. Existing identities are reused. Do not modify the
ledger, force a completion or lift suspension. A replacement package requires
a fresh UUID. Keep any failed target isolated for operator cleanup.

A restored ticket keeps the instant it was raised and its `ticket_number`, which
is also recorded as its `origin` external link. If another ticket at the
destination has the number, the restored one gets the next free number and the
record's outcome says `TENANT_IMPORT:TICKET_RENUMBERED` with both; a document
folder whose record is not in the package is left out as
`TENANT_IMPORT:FOLDER_LEFT_OUT`. The `transfer` report collects both under
`adjustments`. Tickets of transfers applied by an earlier release keep the
`AMP-` number they were given. A source date that breaks the historical-ticket invariants is
reported as `TICKET_SOURCE_DATES_UNUSABLE` on the record's outcome, and a number
another ticket already claimed as `SOURCE_NUMBER_CONFLICT`; reconciliation
accepts only those declared cases.

A contact that belongs to no client is restored without one. Tickets and assets
always have a client in Alga, so a package where one does not is refused
(`TRANSFER_OWNER_MISSING`). A package that uses a built-in document layout the destination
does not have is refused too (`TRANSFER_LAYOUT_MISSING`): upgrade the destination. So is one with a
layout assignment for a client that is not named (`TRANSFER_OWNER_MISSING`): export again from an
updated source, which leaves such assignments out.

Workflow tasks and their history are restored as audit evidence, not as live
tasks: `audit_logs` rows with operation `amp_workflow_history_imported` keep the
action, the states, the time, the author's name and the restored user it resolves
to. The destination's `workflow_tasks` and `workflow_task_history` stay empty, and
a later export carries the evidence again.

Entries of the source's audit log are kept the same way, as `audit_logs` rows with operation
`amp_audit_history_imported`. Such a row has the original time but no user, because nobody did this in the new
workspace: not the admin who ran the import, and not the person of that name. The whole entry is in
`details.amp_record`, and `details.amp_references` names the restored person and record. Features that read their own
entries back, such as the history of an invoice, do not show them. A later export unwraps them, applies its own
allow-list and carries them on.

Require a completed job and a `transfer` report. Compare its identity counts
and per-currency minor-unit totals with the original source. When the package holds stock or orders, `commerce` has their totals; `contractUsage` has those of buckets, prepaid hours, usage and discounts, `contractTemplates` counts templates and presets, and `marketplacePricing` counts pricing rules and what they wait for. Review contract
assignments, invoice charges, credit allocations and billable time. The
worker compares mapped native records, references and stored file hashes.
Paid is the signed sum of all payment rows, including refunds. Outstanding
is invoice total less applied credit and net paid. Verify project deposit
restrictions, client tax defaults, recurring invoice links and unbilled usage.
Review client and contact inactivity and portal user contact associations
before granting access. Unlinked client principals block admission.
Treat any discrepancy, unsupported financial configuration or missing history
as a stop condition. Imported users remain inactive, assignments are held,
workflows stay paused and provider execution state is excluded.

The authorized operator must review access, establish fresh connections
without dispatch, arrange destination administrative access and confirm
the cutover. Use the **target migration job ID**, distinct from the upload job.
The flag records the operator's attestation. The CLI cannot verify external
provider setup.

```bash
npm exec -- tsx --tsconfig tsconfig.json scripts/import-amp-workspace.ts \
  --activate-job "$TARGET_JOB" --tenant "$TARGET" --sha256 "$SHA256" \
  --reviewed-and-reconnected
```

Activation repeats reconciliation, restores active assignments and lifts only
the matching review suspension in a transaction. It records the authorizing
database role and digest. Provision logins and enable reviewed workflows
separately. Subscription provisioning is external. Do not replay historical
payments or resend invoices. For a failed activation retain the suspension,
investigate the reported mismatch and repeat only after review.

Local PostgreSQL, filesystem and pg-boss verification is recorded in the
[transfer scratchpad](../../../ee/plans/2026-12-07-tenant-data-export/SCRATCHPAD.md).

Both directions are exercised by `src/lib/migrations/ampWorkspaceDirection.db.test.ts`
across two installations that share no database and no storage root. Point it at
two disposable, migrated, isolated databases and it transfers a seeded tenant each
way — the Settings export and audited download on one side, the receiving-account
handoff or the secure file, preflight, fresh provisioning, apply, reconciliation
and activation on the other — then compares the restored tenant with its source on
counts, relationships, attachment hashes and balances.

```bash
(
  cd server
  AMP_WORKSPACE_TEST_DATABASE=amp_direction_a_test \
  AMP_TRANSFER_PEER_DATABASE=amp_direction_b_test \
  npx vitest run --config vitest.workspace-db.config.ts \
    src/lib/migrations/ampWorkspaceDirection.db.test.ts
)
```

CI runs both transfer suites in the workspace database lane, on its own database.
To run that lane from a checkout, pin a Postgres of your own; the runner reads its
passwords from `secrets/`:

```bash
TEST_DB_PORT=<port> TEST_DB_NAME=<name> node scripts/run-workspace-db-tests.mjs \
  server/src/lib/migrations/ampWorkspace.db.test.ts \
  server/src/lib/migrations/ampWorkspaceDirection.db.test.ts
```

The suites claim the admitted attempt exactly as `dispatch` hands it over and then
run the registered handler in process. The export and the `--transfer` and
`--activate-job` commands have also run in both directions through live Temporal
workers, between two Enterprise databases with their own storage roots and worker
namespaces on one host. Delivery through a live pg-boss runner, and a transfer
between two separately deployed installations, have not been verified. Run both on
disposable installations before relying on cutover.
