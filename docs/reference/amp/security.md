# AMP security boundaries

An AMP is untrusted input even when Alga tooling produced it.

## Consumer obligations

- Verify ZIP paths, entry counts, declared and expanded sizes, and digests before
  extracting only to a private temporary directory. Verify the SQLite file
  header in `data.sqlite`; open it read-only with
  extensions disabled (`node:sqlite` `readOnly: true, allowExtension: false`),
  from a sandboxed temporary location. Never modify the uploaded file.
- Execute only parameterized SELECTs over the allowlisted tables and columns,
  after an exact schema and format-version check. Never execute
  package-supplied SQL, views, triggers, functions, or `PRAGMA`s.
  `sqlite_master` is read for schema verification only.
- Reject any trigger or view outright (`AMP_FORBIDDEN_SQLITE_OBJECT`); reject
  unknown tables (`AMP_UNKNOWN_TABLE`) and deviant column sets
  (`AMP_SCHEMA_MISMATCH`).
- Stream and batch: never buffer a whole package in a request; read rows in
  cursored batches.
- Treat manifest fields, source names, and error text as untrusted display
  data — escape in UIs, redact secrets from reports and logs.

## Limits

Enforced by the validator with these defaults (`AMP_LIMITS`); deployments may
configure them:

| Limit | Default |
| --- | --- |
| Compressed package size | 1 GiB |
| Expanded package size | 1 GiB |
| Attachment size | 100 MiB |
| ZIP entry count | 50,000 |
| Rows per entity table | 5,000,000 |
| Rows per package (all entity tables) | 20,000,000 |
| Text value length | 64 KiB |
| Authored content field (bodies, editor blocks, workflow graphs) | 4 MiB, JSON depth 64 |
| `extension_json` / `value_json` size and depth | 16 KiB, depth 8 |
| Opaque identifier length | 256 bytes |
| Attachments | SHA-256 validated and associated through the `attachments` table |

## Server-side posture (AlgaPSA)

- Packages upload through the tenant-aware storage path with a streamed
  write and a package-specific size cap — not the legacy asset-CSV cap.
- Downloads are authorized by tenant **and** `import_export:manage`; a package
  routinely contains more than its uploader can otherwise see, so read access
  to clients does not entitle anyone to the file.
- Every job records package hash, producer and version, source system, actor,
  configuration, and a full outcome ledger for audit.
- Records referencing another tenant's data are rejected with
  `AMP_CROSS_TENANT_REFERENCE`; staging, planning, and application are
  tenant-scoped end to end.
- Source packages are retained 30 days after a terminal job state; reports 90
  days.
- Customer workspace exports are authorized against the active session tenant,
  co-managed capability, relationship and customer-admin permission before
  records are read. The exporter creates its package in private OS temporary
  storage and always removes it: a failed build is discarded, and a built package
  is deleted when the download ends. Abandoned staging is removed after 24 hours
  by an hourly sweep.
- The customer export response is not persisted in object storage. The package is built in private
  temporary storage, then streamed from disk to the browser in 64 KiB chunks (never buffered whole) with a
  `Content-Length` set by the handler. The temporary package is deleted when the download ends, when the client
  cancels it, or when the request aborts. A package that is never pulled is removed by the SDK's 24-hour
  temporary-directory sweep. An interrupted download leaves no server-side package to resume; the customer
  starts a new export.
- `Content-Length` and Next.js: the handler sets the header, but Next.js 16 strips `content-length`,
  `content-encoding` and `transfer-encoding` from every streamed App Route `Response` before writing it
  (`sendResponse` in `next/dist/server/send-response.js`: `content-length` is in its `FORBIDDEN_HEADERS`
  list, dropped before `pipeToNodeResponse` streams the body). The browser
  therefore receives the package with `Transfer-Encoding: chunked`. Compression is not the cause: Next's
  compression skips this content type and leaves the length alone. The header is kept on the `Response` the
  route returns, which is what the tests pin; it cannot be forced through a streamed App Route without
  buffering the whole package, which this design avoids. The download is still complete and bounded; only the
  browser's progress percentage is unavailable.

## What safety does not mean

A committed multi-entity migration cannot be rolled back. The safety model is
preflight validation → dependency-ordered checkpoints → idempotent retry →
a truthful outcome ledger. Operators verify with a dry run before applying.

## Workspace lifecycle

AMP packages contain sensitive workspace data and file contents. Serve exports only over the authenticated
customer-admin route, with `no-store, private` and `nosniff`. The package itself has no passphrase wrapper;
use encrypted storage and encrypted transport when moving it between operators or consumers.
The credential vault is excluded, not serialized in cleartext or as a legacy vault envelope.

The audit log can hold request bodies, email and IP addresses, and hints of secrets. Only operations and fields that were
reviewed leave (`auditEntryPolicy.ts`). Everything else is held back and counted, and a field named like a secret is
dropped wherever it is. Operations that are held back are counted in the database and their entries are never
loaded. The spool file of the export has mode 0600 in a private directory and is deleted with
the other staged files.

The exporter stages bytes in process-owned mode-0700 directories and mode-0600 files. It deletes its
captured staging files once the package is sealed, and deletes the package itself when the download
ends, is cancelled or aborts, including on failure; an interrupted download leaves no reusable
server-side package. An hourly sweep removes abandoned directories older than 24 hours (at most one
sweep interval after expiration). Filesystem cleanup failures are contained; subsequent sweeps retry.
The caller must close SDK readers to release their temporary files promptly.

Import verifies every attachment's size, digest and ownership before staging any records. Verified bytes
are staged transactionally in `migration_staged_attachments`, under the migration job and target tenant.
Native file writes use the shared storage upload-session journal: a failed write/transaction is recovered
without deleting another import's bytes. File metadata and the identity mapping commit together.
Successful imports delete their staged bytes immediately. Failed imports retain verified bytes for
30 days; the existing file-upload recovery maintenance job prunes expired AMP staging per tenant.
Deleting the migration job also cascades to its staging. Retry after expiry restages the original AMP
package. Native files and identity mappings survive staging cleanup. Reports follow migration-job retention.

A tenant admin may restore a tenant-owner export into their own new tenant. That admission is separate:
`target_policies.transfer.admission = 'tenant_admin'` on a job with `created_target = false`, written only by
`tenantImportAdmission.ts`, bound to the session's tenant and the package digest, and holding the tenant
under its own suspension reason `amp_tenant_import`. Neither admission passes the other's checks. The rules
are in [workspace-import.md](./workspace-import.md#import-a-full-export-into-a-new-tenant-from-settings).

The operator's full workspace admission requires database-owner authority, a fresh UUID distinct from the source,
and all four safety policies. An existing tenant is accepted only to resume the exact package hash
already admitted by this service. The kill switch rejects installation imports before reading packages
or creating tenants. Browser exports retain the same capability and tenant-local admin checks.

Fresh import targets use the native tenant dispatch suspension (`suspended_at`, reason
`amp_workspace_review`) from creation onward. Job dispatch and tenant maintenance exclude them;
storage recovery/retention remains enabled as housekeeping. Completion does not release this gate.
After reviewing records, users, workflows and new connections, an installation operator can release
this specific suspension through the existing `resumeTenant` mechanism. No import command activates
users or clears another suspension reason.

Workspace export retains a separate 500,000-row per-entity memory bound. Stored
imports also obey the configured storage upload limit (500 MiB by default);
the AMP format package limit remains 1 GiB.
