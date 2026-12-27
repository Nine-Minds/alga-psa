# PRD — Tenant Export and Alga-to-Alga Transfer

- Slug: `tenant-data-export`
- Date: `2026-12-07`
- Status: Expanded by operator amendment on 2026-12-15; transfer acceptance is pending.

## Summary

Give every tenant a self-serve way to export its own data from
**Settings → Import/Export**. An admin starts an export, it runs as a background job, and the
finished export appears in a history list with a download that expires. The export is offered
as a re-importable AMP package (`.amp`), as a ZIP of per-entity CSV files, or both, all taken
from one database snapshot.

The end state is that a tenant can take out **all** of its data except secrets. That is
reached in steps; all three are now required by this card:

1. **Phase 1 — workspace export for all tenants.** Open the existing full workspace export
   (about 100 entity types plus file bytes) to any tenant, add the job, history, download and
   CSV bundle.
2. **Phase 2 — billing data.** Add contracts, invoices, quotes and billable time as new AMP
   entities so they travel in both formats.
3. **Phase 3 — Alga-to-Alga transfer.** Restore a fresh destination including
   historical financial state and prove both deployment directions (FR29–FR35).

The operator amendment requires financial history and reconciliation now; incomplete
coverage must be reported and cannot count as a successful full transfer.

## Problem

The page is called Import/Export but only imports. Export exists in three places, none of
which a normal tenant admin can use:

| Mechanism | Covers | Reachable by |
| --- | --- | --- |
| `GET /api/migrations/export` | clients, locations, contacts, tickets, comments, assets | anyone with `import_export:manage`, but no button points at it |
| `/msp/co-management/export` | ~100 workspace entity types + files | EE, co-managed customer admins only |
| Tenant-management extension dump | raw tenant tables to S3 | Nine Minds operators only |

An MSP that wants a copy of its data (backup, audit, moving systems, answering a customer's
data request) has to ask us. Nothing they can get today opens in a spreadsheet, and nothing
includes billing data.

## Goals

- A tenant admin can export their tenant's data without contacting Nine Minds.
- The export is complete enough to be useful on its own: workspace records, files, and (Phase 2)
  billing records.
- Two formats from one snapshot: `.amp` for re-import and migration, CSV bundle for people.
- Exports run in the background and survive the user leaving the page.
- Every export and every download is attributable to a user.
- What was left out is stated in the export itself, never silently dropped.

## Non-goals

- Scheduled or recurring exports.
- Selecting individual entities, date ranges or clients. An export is the whole tenant, with
  one switch for including files.
- Replaying payments, invoice delivery, notifications, workflows or accounting sync during import.
- Exporting secrets: the credential vault, sessions, provider tokens and connection secrets
  stay excluded in every format.
- Multi-volume packages. One package is capped at 1 GiB of files, which is enough for now;
  an export that does not fit says so and can be run without files.
- Changing the co-managed customer-admin export at `/msp/co-management/export` or the
  operator dump. Both keep working as they do now.
- Email or push notification when an export finishes.
- Removing the direct `GET /api/migrations/export` endpoint (it is in the published OpenAPI).

## Users and Primary Flows

**Persona:** MSP owner or admin holding `import_export:manage`.

**Flow A — start an export**

1. Opens Settings → Import/Export, switches to the **Exports** view.
2. Clicks **New export**. A dialog shows what will be included, an estimate of record count
   and file size, and two choices: format (AMP package, CSV bundle, both) and whether to
   include files.
3. Confirms. The dialog closes and a new row appears in the export history as *Queued*.

**Flow B — follow and download**

1. The row moves through *Queued → Running → Completed*, showing the entity currently being
   read and counts so far. The view refreshes on its own.
2. On completion the row offers a download per artifact, the record counts, the list of
   exclusions with reasons, and the expiry date.
3. The admin downloads. The download is recorded against the export.
   A permission change, missing artifact or expiry during the request shows a localized
   message in Settings without navigating to an API error. The browser streams the
   attachment to disk; the UI never buffers the entire package as a Blob.

**Flow C — failure and cancel**

- A running export can be cancelled; it ends as *Cancelled* with no artifact.
- A failed export shows a readable reason and a **Run again** action.

**Flow D — expiry**

- Download availability and the displayed state use `expires_at`, including when
  Settings stays open and retention has not yet changed the stored state. An expired
  completed row offers **Run again** without claiming its bytes have already been deleted.
- After the retention window the artifacts are deleted and the row stays in history as
  *Expired* with who ran it, when, and what it contained.
- Housekeeping includes suspended tenants. Upload ownership must be durable before
  provider writes and released atomically with the export inventory commit. Recovery
  must cover crashes without file metadata, older uploads absent from the inventory,
  and abandoned jobs whose history is never opened. Failed deletion is retried.

**Read-only users** with `import_export:read` see the history but cannot start, cancel or
download.

## UX / UI Notes

- The workspace gets two views, **Imports** (today's migration jobs home, unchanged) and
  **Exports**. A segmented control or tabs at the top of `MigrationsWorkspace`; the URL keeps
  the view (`?view=exports`) so a link lands in the right place.
- Exports view: one card with title, one-paragraph description, **New export** button, and the
  history table: started, started by, formats, state, size, expires, actions.
- Row detail (expand or drawer): per-entity record counts, exclusions grouped by reason,
  artifacts with size and SHA-256, download history.
- New-export dialog states plainly that the export contains the whole book of business and
  that secrets are never included.
- One export may run per tenant at a time. While one is queued or running, **New export** is
  disabled with an explanation.
- Empty state explains the two formats in one sentence each and links the AMP reference.
- All text through `t()` in the `msp/settings` namespace under `importExport.export.*`, every
  locale. Every interactive element carries a kebab-case `id`.
- Remove the dead "Asset export tooling is coming soon" string and fix the workspace
  description that promises "automated data flows".

## Requirements

### Functional Requirements

**Phase 1**

- FR1. Export job record per export with state, requester, options, counts, exclusions,
  artifacts, error and timestamps.
- FR2. States: `queued`, `running`, `completed`, `failed`, `cancelled`, `expired`.
- FR3. Starting an export claims the single per-tenant running slot atomically; a second
  start while one is active is refused.
- FR4. The feature ships in both editions. One handler, `handleTenantExportJob` in
  `@alga-psa/jobs`, runs natively in the Temporal worker on EE and under pg-boss in the server
  process on CE (amended 2026-12-17; it was forwarded from the worker to a web pod before).
- FR5. Records and file metadata are read in one repeatable-read snapshot; both formats are
  generated from that one snapshot.
- FR6. A **tenant-owner export profile** for `AmpExportService`: the full workspace entity
  catalog with files, admitted by `import_export:manage` instead of the co-managed
  export-admin boundary. A tenant exporting its own data gets all of it: exclusions that
  exist only to protect the co-managed boundary (private, draft and unclassified documents,
  commercial folder rules) do not apply to this profile. The credential vault stays excluded.
- FR7. Phase 1 keeps commercial time records excluded and declares the exclusion; Phase 2
  lifts it.
- FR8. The AMP artifact validates with the SDK validator before the job is marked complete.
- FR9. The CSV bundle is a ZIP containing one `<entity>.csv` per non-empty entity, an
  `exclusions.csv`, a `manifest.json` (package id, snapshot window, counts, producer version)
  and a `README.txt` describing the layout. With files included, bytes are under
  `files/` and `files.csv` maps each record to its path.
- FR10. CSV files are UTF-8 with BOM, RFC 4180 quoting, ISO-8601 timestamps, and reference
  columns that carry both the referenced record id and its display name where the snapshot
  has one.
- FR11. "Include files" off produces records only, and the export records one exclusion
  saying files were not requested.
- FR12. Progress is persisted during the run (current entity, counts) and readable by the UI.
- FR13. Cancel is honoured at entity and file boundaries and between bounded pages
  of the six core entities; partial artifacts are deleted. Core extraction reports
  cumulative progress and never loads all six tables concurrently.
- FR14. Artifacts are stored in tenant storage, not as user-visible documents, and are
  downloadable only through an authenticated route that re-checks permission and expiry.
- FR15. Artifacts expire 7 days after completion; a cleanup job
  deletes the bytes and marks the export `expired`.
  The UI disables downloads at expiry independently of this sweep, and translates
  download errors in place while preserving streamed delivery (review finding 3).
- FR16. Every download writes an audit row: export, artifact, user, time.
- FR17. Before starting, the dialog shows an estimate (record counts, total file bytes) and
  whether the export fits the AMP limits. When files would exceed the package limit the user
  is told before they start and can proceed without files. Start is disabled until
  an estimate succeeds and the selected file mode fits. Reopening the dialog
  invalidates its old estimate; stale responses cannot enable Start.
- FR18. An export that hits a hard limit mid-run fails with a message naming the limit and the
  entity, never a generic error. Core and workspace entities share the 500,000-row
  writer ceiling, independently of the larger AMP reader limit. Core native reads
  use keyset pages of at most 1,000 rows and a bounded overflow probe.
- FR19. A worker that dies mid-run does not leave an export stuck in `running`: recovery marks
  it failed and frees the tenant slot.
- FR20. UI as described in UX notes, including read-only behaviour.
- FR21. Reference docs: `docs/reference/amp/workspace-import.md` gains the tenant export
  section; the public user docs get an "Export your data" guide.

**Phase 2**

- FR22. New neutral AMP entities for billing, defined in `packages/migration-spec` and covered
  by the conformance fixture: contracts and contract lines with their service configuration,
  invoices with charges and tax lines, quotes with items, and the billing fields of time
  records. Supporting catalogs they reference (tax rates and regions, service prices) travel
  too.
- FR23. Extractors in the workspace mapping for each new entity, tenant-scoped, in the same
  snapshot.
- FR24. The tenant-owner profile includes commercial time records with their billing fields
  and drops the Phase 1 `commercial` exclusion.
- FR25. Monetary values are exported as integer minor units plus currency code, matching how
  they are stored; the CSV bundle adds a decimal-formatted column beside each.
- FR26. The CSV bundle includes the new entities with no code path of its own (it is driven by
  the entity catalog).
- FR27. A full tenant transfer must restore billing and its references and reconcile
  currencies, tax, totals, paid amounts and outstanding balances. Carried/skipped billing
  is never full-transfer success. Ordinary partial imports retain explicit carried outcomes.
- FR28. The co-managed customer-admin export continues to exclude commercial data.

### Non-functional Requirements

- The package is never held in memory: build on private temporary disk, stream to storage,
  stream to the browser (as the existing exports do).
- Every query is tenant-scoped through `tenantDb`; new tables carry `tenant` in the primary
  key and are distributed on it. No RLS.
- An export of a tenant with no data completes and produces a valid, nearly empty package.

## Data / API / Integrations

**New tables** (CE migration, Citus-distributed by `tenant`, no RLS)

- `tenant_export_jobs` — PK `(tenant, export_job_id)`. Columns: `requested_by`, `state`,
  `formats` (jsonb array), `include_files`, `profile`, `job_id` (runner id), `package_id`,
  `progress` (jsonb), `row_counts` (jsonb), `exclusions` (jsonb summary), `artifacts`
  (jsonb: kind, file id, size, sha256), `error`, `queued_at`, `started_at`,
  `cancel_requested_at`, `completed_at`, `expires_at`, `created_at`, `updated_at`. Partial
  unique index on `(tenant)` where state is `queued` or `running`.
- `tenant_export_downloads` — PK `(tenant, download_id)`: `export_job_id`, `artifact_kind`,
  `user_id`, `downloaded_at`.

A separate table rather than `migration_jobs`, whose required columns (`source_file_name`,
`package_sha256`, preflight fields) describe an uploaded package.

**Server**

- `server/src/lib/migrations/AmpExportService.ts` — add the tenant-owner profile; progress
  and cancellation hooks in `exportWith`.
- `server/src/lib/migrations/workspaceExport.ts` — exclusions become profile-driven.
- `server/src/lib/migrations/csvBundle.ts` (new) — `AmpPackageRows` + staged files → ZIP.
- `server/src/lib/migrations/tenantExportJob.ts` (new) — handler, recovery, retention.
- `server/src/lib/migrations/tenantExportActions.ts` (new) — `withAuth` actions: estimate,
  start, list, get, cancel.
- Job name `tenant_export`, registered beside `migration_apply` in
  `server/src/lib/jobs/registerAllHandlers.ts`, `server/src/lib/jobs/index.ts` and
  `ee/temporal-workflows/src/activities/job-activities.ts`.
- `GET /api/migrations/exports/[exportJobId]/download?artifact=amp|csv` — streams the
  artifact with the same hardened headers the co-managed handler sets.

**Phase 2**

- `packages/migration-spec/src/workspace.ts`, `tables.ts`, conformance fixture; spec minor
  version bump (`2.3.0`), `compatibility.ts` accepts it. Main already uses 2.2 for
  catalog additions; the unpublished export branch reused that version for billing.
  Preserve both older schema variants and distinguish extended exports as 2.3.
- `server/src/lib/migrations/workspaceMapping.ts` — billing extractors.
- `docs/reference/amp/data-dictionary.md` and `spec.md`.

## Security / Permissions

- Start, cancel, download: `import_export:manage`. List and view: `import_export:read`.
- Internal users only; client-portal users are refused.
- Tenant comes from the session, never from the request.
- Download route: same-origin check, permission re-checked at download time (a user who lost
  the permission after the export finished cannot download), `Cache-Control: no-store`,
  `nosniff`, sandbox CSP, attachment disposition.
- Generic file downloads, streams, seekable inputs, metadata replacement and deletion must
  reject tenant-export artifacts. Only the authorized export route may open the bound
  job/format artifact; it records the download before returning bytes. Retention uses its
  separate server-owned cleanup path. Knowing a file ID grants no export access.
- Unrecognized failures expose only localized generic copy and a safe failure code;
  technical diagnostics stay in worker logs identified by export job ID. Legacy stored
  error messages must not be returned or rendered as raw technical detail.
- Artifact storage paths are under the tenant prefix and are validated before any provider
  read, as `tenantFileLocator` does today.
- CSV cells beginning with `=`, `+`, `-`, `@`, tab or CR are neutralised to prevent formula
  injection when opened in a spreadsheet.
- Secrets are excluded by construction (the entity catalog has no entity for them) and by an
  explicit `secret` exclusion row.

## Observability

Nothing beyond the job record itself and the standard job-runner logging.

## Rollout / Migration

- One CE migration adds the two tables. No backfill.
- No feature flag. Phase 1 ships whole; Phase 2 ships when its entities pass conformance.
- Phase 2 raises the AMP format to a new minor version; packages from Phase 1 stay valid.
- The OpenAPI inventory is regenerated for the new download route.

## Later phases

Not scheduled and not in `features.json` yet. Each gets its own breakdown when picked up.

- Payments, credits and financial transaction history are now required in this card,
  not a later phase. Provider bindings and accounting dispatch stay excluded.
- Any other tenant data the workspace catalog and Phase 2 still leave out. The way to find it
  is to diff the exported entity catalog against the tenant table manifest in `@alga-psa/db`
  (`tenantExportOrder`), which already lists every tenant table for the operator dump.
- Secrets stay out in every phase.

## Open Questions

None blocking. Settled on 2026-12-07:

- The 1 GiB package limit is enough for now; no multi-volume work.
- Community Edition gets the feature.
- Retention is 7 days.
- Private and draft documents are included; the tenant gets all of its own data.
- Superseded on 2026-12-15: full financial restoration, including payments, credits
  and transaction history, is required before a transfer is complete.
- `import_export:manage` is granted to the Admin role only by
  `server/migrations/20251102090500_add_import_permissions.cjs`, so only admins can export
  unless a tenant has changed its roles.

The export and preflight code in `packages/jobs` does not import `@alga-psa/co-managed`.
Conversation files are read through a source that package registers at server boot and in the
Temporal worker (`shared/lib/conversationFileExport.ts`). If a workspace has such files and no
source is registered, the export fails rather than leaving them out.

## Acceptance Criteria (Definition of Done)

**Phase 1**

- An admin of an ordinary tenant (no co-managed capability, CE or EE) starts an export from
  Settings → Import/Export, leaves the page, comes back and downloads both artifacts.
- The `.amp` artifact passes `alga-migrate validate` and imports into an empty tenant through
  the existing import flow, recreating clients, contacts, tickets with comments, assets,
  projects, documents and files.
- The CSV bundle opens in a spreadsheet with one file per entity, readable headers, correct
  non-ASCII text, and no formula execution from hostile cell content.
- Both artifacts report identical record counts per entity.
- The export lists its exclusions, including the credential vault and (Phase 1) commercial
  time.
- A user without `import_export:manage` cannot start, cancel or download; a user of another
  tenant cannot see or download the export.
- Each download appears in the export's download history.
- After the retention window the files are gone from storage and the row reads *Expired*.
- A killed worker leaves no export stuck in *Running*.

**Phase 2**

- The same export additionally contains contracts, invoices, quotes and billable time in both
  formats, with totals in the export matching the totals shown in the product for a sample
  invoice, quote and contract.
- The co-managed customer-admin export output is unchanged.


## Phase 3 — Authorized Alga-to-Alga tenant transfer (2026-12-15)

This amendment supersedes the export-only non-goal, original FR27 and any
acceptance test equating carried billing with a complete transfer. Keep tenant
exports, CSV, co-managed restrictions and ordinary partial imports.

- FR29. Support self-hosted → hosted and hosted → self-hosted independently.
  Deployment model is distinct from product edition and co-management. An ordinary
  tenant with co-management off must be eligible.
- FR30. Reuse chunked upload, preparation, validation, staging, preflight, worker
  application, identity ledger and resume. Normal uploads cannot authorize target
  creation. Destination admission is server-owned and binds the package digest,
  package ID and fresh target tenant, with an auditable authorized operator handoff
  where provisioning requires installation authority. No privileged browser credentials.
- FR31. Refuse unrelated/nonempty destinations and wrong-package resumes. Preserve
  database-owner admission checks and inactive imported users. Imported outbound
  work remains paused until authorized review, reconnection and activation.
- FR32. Preflight version pairs, target capabilities, limits, exclusions and every
  unsupported entity before tenant mutations. Older packages remain usable for partial
  imports; incomplete packages cannot pass full-transfer readiness. Recovery guidance
  must identify whether to upgrade, re-export, provision or use a partial import.
- FR33. Restore contracts and assignments, lines and service configuration, tax and
  price catalogs, quotes/items, invoices/charges/tax lines, billable time and links,
  payments, credits, allocations and transaction history. Preserve historical values
  and balances without recalculating charges or dispatching external activity.
- FR34. Reconcile source/destination counts, relationships, attachment SHA-256,
  currencies, tax, totals, paid and outstanding amounts. Any skipped billing,
  unresolved reference or mismatch blocks completion. A restored ticket keeps the
  instant it was raised and carries the number the source showed a human as its
  origin identity; only a fallback the record's own outcome declares is accepted.
- FR35. Prove both directions separately with actual Settings downloads and destination
  imports using disposable seeded databases, storage and applicable workers. Exercise
  interruption, idempotent retry, package mismatch, unauthorized admission, nonempty
  target, disabled co-management, isolation and older-reader refusal. Record versions,
  job IDs, counts, exclusions, reconciliation and recovery evidence.

### Acceptance and execution constraints

No customer or production data. Resources outside the worktree must carry `mc4`
and be removed. No runtime is currently provisioned. Never use localhost:3000.
The latest browser constraint permits at most one headless screen load; the full
browser walkthrough belongs to the pipeline. Unrun directions, database, storage,
worker and browser checks must remain explicit gaps; unit tests do not prove them.

### Current capability statements (review correction, 2026-12-15)

Export history and format selection must explain the files requirement, operator
handoff and compatibility check. Ordinary partial imports retain a carried-billing
warning. Only a fresh target that passes financial reconciliation can complete
a transfer. Directional acceptance requires independent deployment evidence.
File sizes, including failure diagnostics, use localized numbers and units in every
export view. CSV attachment-byte projections must never replace native business paths
on document folders, folder rules or software installations.

### Review follow-up: core extraction and action errors (2026-12-15)

Unknown list, detail, estimate, start and cancel exceptions must use the existing
translated action fallback, never raw network/provider text. Recognized errors and
masked-server support references keep their localized messages. This change does
not alter ordinary partial-import diagnostic behavior.

Review findings 4 and 5 are repaired by bounded core extraction and export action
error rendering. Findings 1–3 remain implementation gaps: authorized downloaded-AMP
destination admission through the worker pipeline, full financial transport and
restoration, capability preflight, reconciliation and comprehensive activation
controls. FR29–FR35 remain required; these repairs do not satisfy them or either
directional acceptance proof.

## 2026-12-16 implementation requirements

F079–F086 remain mandatory. Financial history uses a distinct additive AMP 2.4
format; 2.0–2.3 readers remain supported on this reader, including both legacy
2.2 shapes. A format-valid older package is not evidence of complete financial
coverage. Add explicit invoice payments, transactions, credits, allocations,
billing profiles and invoice/time links. Preserve billing-profile partitions
and exact integer minor units; reject fractional or unsafe values rather than
rounding. Provider metadata and authorization state are never transported as
opaque JSON. Missing configuration/history must continue to block a complete
transfer. Preflight must distinguish package readability from restore capability.

The current operator permits at most one quick headless screen load. Full
directional browser acceptance belongs to the pipeline; database tests in this
round cannot be recorded as either directional Settings acceptance.

## Transfer acceptance update for AMP 2.5 (2026-12-16)

This update supersedes earlier implementation status notes. Keep FR29–FR35.
AMP 2.4 carries financial history. AMP 2.5 adds the configuration, currency
defaults, ownership and historical links needed by the transfer worker.
The server must distinguish a validated receiving upload from the separately
provisioned target. Permit only the admitted attempt to run through review
suspension. Refuse a second package, a populated target, incomplete source
coverage or destination schema, and any transfer with unresolved ledger
identities. An operator must confirm the original source digest independently.

Compare source amounts and links against the restored rows, including credit
provenance, signed payments including refunds, charge tax, debtor and tenant currency defaults,
service pricing, invoice/time links and attachment hashes. A retry must verify
previously committed identities. Activation requires new authorization, operator
attestation of review and reconnection, and a second reconciliation. Users,
auto-invoicing and workflows remain disabled for separate review.

The local worker and operator evidence in SCRATCHPAD.md covers supported
configuration. Unsupported pricing and other business exclusions block the
transfer. FR35 still requires two separate Settings runs on disposable hosted
and self-hosted installations, including the applicable production-style runners.

## AMP 2.6 transfer acceptance (2026-12-16)

Full transfer requires 2.6.x at admission, worker apply and activation.
Earlier 2.x packages remain readable for compatible legacy operations.
Re-export from a compatible source for transfer. Preserve the project
restriction of a deposit, client and profile tax rules, location regions,
usage quantities and invoice links, and canonical recurring periods.
Regenerate schedule keys using destination IDs. Reject unsupported pricing,
usage or timing data before provisioning. Count signed refunds in net paid.
Recheck the restored payment rows, tax, credit references and balances at
activation.

Preserve client and contact activity and portal ownership. Keep every login
disabled for separate authorized review. Exclude migration input, staging
and generated exports in both profiles. Ignore unused file tombstones.
Reject dangling live references. An accepted cancellation precludes a
completed export. Ordinary partial imports may stage billing with an
explicit carried outcome. Full workspace admission remains operator-only.

## Transfer acceptance update for AMP 2.7 (2026-12-17)

AMP 2.7 is the first format a full transfer may read, and it is defined here: it
has never shipped in an earlier release, so its table set is exactly the one the
reader requires. Beyond the 2.6 coverage it carries price-book ownership of
catalog rates and scheduled item availability, the client billing cadence an
invoice settled, the per-client billing policy and cycle anchor those windows are
counted from (`client_billing_settings`, less the provider publishing
preferences, which bind an external payment account), payment-reversal identity,
tenant tax policy and number sequences, the client billing contact and location
billing details, and the ad-hoc and interaction work-item kinds of billable time.
A 2.6 or older package stays readable for a partial import and is refused for a
full transfer, with recovery naming the re-export.

A package whose only files are attachments of other entities — every document
hanging off a comment, a ticket or a project — is a valid shape and must restore:
the staging files phase opens for the synthetic file rows those attachments need,
counted from the package rather than from entity row counts.

The archive a refused whole-tenant handoff retains is the source tenant's entire
book of business. It is served only to an internal principal holding
`import_export:manage`, every read is audited, and the maintenance sweep removes
the archive itself once the source retention window closes.

The estimate must measure what the writer will actually produce: bytes of the
files that travel, and the CSV bundle's own archive entries alongside its files.

## Directional acceptance and the co-managed byte ceiling (2026-12-17)

FR35's two directions are satisfied by running the whole transfer twice across
two installations that share nothing: each direction exports from one
installation's own Settings screen (its background export worker, its storage
root, its audited download) and restores into a fresh tenant on the other,
through preflight, server-owned admission, the apply worker, reconciliation and
activation, and the restored tenant is then compared against the source it came
from — counts and relationships for clients, contacts, tickets and comments,
assets, projects, documents and attachment bytes by hash, and billing down to
currency, tax, total, paid, applied credit and outstanding. The direction that
restores into a hosted account additionally goes through the receiving upload
and stops at the audited operator handoff with nothing staged; the direction
that restores into a self-hosted installation runs with co-management off and
checks that the same package relabelled to an older format is refused with
recovery instructions rather than restoring a partial tenant.

What that proof does not cover stays an explicit gap: the in-browser
walkthrough, which belongs to the pipeline, and delivery through a production
pg-boss or Temporal runner — the proof claims the admitted attempt exactly as
`dispatch` hands it over, then runs the registered handler in process.

A tenant whose attachments outgrow one package is not a failed export on the
co-managed customer-admin screen. That screen has no estimate and no
records-only choice, so it keeps delivering the package that fits and declaring
the remainder, as it always has. Only a surface that first estimates the
package and can offer a records-only run may refuse the whole run on the
cumulative byte ceiling.

Tenant content is bounded by its own limit, not the extension-metadata one. An
editor's block document, a workflow definition graph, a comment or document body
is authored content: AMP bounds it at 4 MiB and, for JSON, nesting depth 64,
while `extension_json` and `value_json` keep the 16 KiB / depth-8 ceiling that
exists to stop a producer smuggling a payload through a metadata field. Applying
the metadata ceiling to workspace JSON made every export of an ordinary tenant
fail: a 17 KB page and four workflow definitions nested 14 deep were reported as
invalid values, the package was refused by the writer's own validator, and the
admin saw only "the export failed before it could be written." A content field
that still cannot travel now leaves its own record intact and is declared as an
exclusion, so one oversized page never costs a tenant its transfer.

## Review round: exposure, limits and the export in the worker (2026-12-17)

- FR36. An export artifact, a migration source and a migration package are never reachable as
  a document. Every path that streams `external_files` without `StorageService` refuses a marked
  file; creating a document on one, or replacing a document's file with one, is refused; the
  Exports screen receives no file-store id. Knowing a file id grants nothing.
- FR37. Authored content (`ampContentFields`) is cut at the 4 MiB content limit, other text at
  64 KiB; any value that had to be shortened is listed in the export's exclusions as
  `TEXT_SHORTENED` as well as a package diagnostic.
- FR38. A SQL `DATE` column exports as its calendar day in any process time zone; a timestamp
  as its UTC instant. Which applies follows the column, not the AMP field kind.
- FR39. `20261208090000_create_tenant_export_tables` can stop after any statement and finish on a
  re-run with the same schema, on PostgreSQL and on Citus.
- FR40. The export runs natively in the Temporal worker (EE) and under pg-boss (CE). The activity
  heartbeats; a lost or redeployed worker's attempt is restarted from a new snapshot that first
  deletes what the earlier attempt stored; an attempt number on the row fences every write, so
  there are never two active attempts or two artifacts of a kind; a cancellation from the admin or
  from Temporal ends the export as `cancelled`.
- FR41. An export too large for its process's memory budget is refused before reading any row,
  with a localized `TOO_LARGE` failure naming what it needs and what is available; the package is
  sealed and validated off the host's main thread.
- Measurements are in `docs/reference/amp/workspace-import.md` (Memory) and the scratchpad.
- FR42. Every mapped column exists in the migrated schema. Workflow history carries its author
  as a `people` reference (`workflow_task_history.user_id`) plus a display name, and a notice
  about details an installation does not store names no column.
- FR43. A contact without a client transfers as it stands. Tickets and assets still require one.
- FR44. Roles a capability owns (`roles.managed_by`) are withheld from a tenant-owner export with
  their grants and assignments, and declared; a package carrying a reserved role name is refused
  at preflight, before a destination exists.

## Review round: billing data that was neither carried nor declared (2026-12-18)

- FR45. A full transfer restores the billing records an ordinary tenant uses: prepaid hour blocks,
  contract price schedules, project billing, fixed-fee ticket services, fixed-fee invoice detail,
  payment terms, units of measure, service prices per billing mode, per-user-type and labor cost
  rates, invoice notes, and quote decisions and activity.
- FR46. A restored billing record keeps every column AMP can express. An identity inside a JSON
  document travels as a package reference and is resolved at the destination; no source id is
  copied. Tenant billing defaults, client tax identity and the billing profile a ticket, an asset,
  a location or a project bills through are part of this.
- FR47. The writer declares every billing table that holds rows and every billing column that holds
  a value AMP cannot express, and preflight refuses the package. A table added to the product fails
  a test until someone decides which of these applies.

Not restored, and therefore refused when a tenant has them: contract line buckets, prepaid block
configuration and unit pricing revisions, discounts, contract templates and line presets, ticket
and project materials, sales orders, custom invoice and quote layouts, portal access per billing
profile, external tax import records, aggregate usage, and tax holidays, thresholds and composite
rates. Purchase orders, vendor bills and stock are refused too. The full list is
`packages/jobs/src/lib/migrations/uncarriedRecords.ts`.

## Review round: history that blocked, and data left behind unsaid (2026-12-18)

- FR48. Every identity key a product writer stores inside a billing document is known to the
  exporter, and a test reads those writers. An identifier another system issued (an email
  provider's message id, an outside quote number) travels as text. Ordinary history, such as a
  taxed manual line, an emailed or revised quote, or a released prepaid block, does not block.
- FR49. Business data outside billing that AMP cannot carry is declared: one statement per area of
  records, one per record type for its fields. Statements name the area or field in the admin's
  language. Execution state, logs, connections and personal preferences are not declared one by
  one, and the export dialog says so.
- FR50. Data outside billing does not block a transfer, because tags or ticket due dates would
  refuse almost every tenant. The operator must accept the list before a destination is created,
  and the transfer report keeps it.

## Review round: stored billing documents (2026-12-18)

- FR51. A document filed against an invoice, a quote or a contract travels with its bytes and its
  link, and does not block a transfer. That covers the PDFs the product files on sending, download
  and acceptance, and uploaded contract files. Documents linked to a product still block, as the
  product catalog does. A link to a deleted record is dropped, because nothing is left to carry.
  The co-managed export still leaves every billing document out.
- FR52. Each exclusion in a package has its own id, whatever was declared or withdrawn before it.

## Review round: current main integrated (2026-12-19)

- FR53. A custom payment term keeps its place in the list. `payment_terms.position` carries the
  order main added; it is part of 2.7, which was never published.
- FR54. Marketplace pricing rules, contract quantity bindings, quantity applications and
  reconciliation issues are declared as one area and block a transfer: they decide prices,
  quantities and billing holds. Quantity revisions per client assignment and their mid-period
  segments block with the other contract unit pricing. The marketplace workflow delivery ledger
  holds no business data and is not declared.

## Review round: products and quote opportunities (2026-12-19)

- FR55. A tenant-owner export leaves out products and their prices, as its catalog statement says.
  A record that names one travels with the link cleared, or is left out when it requires one; both
  are declared. The estimate and the memory check count the same rows. The co-managed export keeps
  its catalog rows unchanged: name, description, unit and active state, without rates, SKU or cost.
- FR56. A quote's link to an opportunity is an acceptable omission like the opportunity itself. It
  is declared as a quote detail and does not block a transfer.

## Review round: exclusion wording and renewal rules (2026-12-19)

- FR57. No exclusion sentence shows a column name. A cleared link is named by the record type it
  pointed at, in the reader's language. Shortened text is reported once per record type, with the
  total; the package diagnostics still name the field and the record.
- FR58. Marketplace renewal window rules are declared as their own area and do not block a transfer.
  They hold lead times for workflow triggers, not money, and refer to marketplace connections that
  are set up again at the destination.
- FR59. Scheduled reports, with their run history, are declared the same way. Nothing starts emailing
  reports from the destination until someone there schedules it.
- FR60. The link between a ticket comment and the time logged with it is declared the same way. The
  comment and the time entry are both restored, with their amounts, so no balance depends on the link.
