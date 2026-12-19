# Scratchpad — Tenant Data Export

- Plan slug: `tenant-data-export`
- Created: `2026-12-07`

## Decisions

- (2026-12-07) Scope is phased: Phase 1 opens the full workspace export (records + files) to
  every tenant; Phase 2 adds billing data (contracts, invoices, quotes, billable time).
  Confirmed by Natallia.
- (2026-12-07) Two formats from one snapshot: `.amp` package and a ZIP of per-entity CSVs.
  Confirmed by Natallia.
- (2026-12-07) Delivery is a background job with history on the Import/Export page, progress,
  expiring download and an audit trail. Confirmed by Natallia.
- (2026-12-07) Own table `tenant_export_jobs` instead of reusing `migration_jobs`: that table's
  NOT NULL columns (`source_file_name`, `package_sha256`) and preflight fields describe an
  uploaded package. Planner's choice, not yet reviewed.
- (2026-12-07) "Expiring download link" is an authenticated route plus `expires_at`, not a
  presigned storage URL, so permission is re-checked at download time. Planner's choice.
- (2026-12-07) Co-managed export and operator dump are left untouched. The co-managed handler
  could later move onto the same job; not in this plan.

- (2026-12-07) Natallia settled the open questions: 1 GiB limit is enough for now (no
  multi-volume); CE gets the feature; retention 7 days; private and draft documents are
  included ("give out all data"); end state is all tenant data, with what follows Phase 2 not
  yet assigned to a phase.

## Discoveries / Constraints

- `AmpExportService.exportTenant()` deliberately adds a `core-record-export-only` exclusion;
  `exportWorkspace()` is the full path and takes an optional `authorize` callback. The only
  caller of `exportWorkspace` is `ee/server/src/lib/co-managed/ampExportHandler.ts`.
- Both existing exports are synchronous: build on private temp disk, stream, delete on close
  (`packageDownload.ts`). Nothing is stored, so there is no history today.
- `workspaceExport.ts` hard-codes co-managed-boundary exclusions: private/draft/unclassified
  documents (`msp_private`), commercial time records via `readTimeEntryBillingMode`
  (`commercial`), commercial folder rules. These need to become profile-driven.
- `readTimeEntryBillingMode` is called once per time record inside the snapshot. Fine for a
  customer workspace; check cost on a tenant with hundreds of thousands of entries.
- Limits in `packages/migration-spec/src/limits.ts`: 1 GiB package, 100 MiB per attachment,
  50 000 ZIP entries, 500 000 rows per entity, 2 000 000 rows per package. The exporter throws
  `AMP <entity> row limit exceeded`; an over-limit file becomes an `attachment_unreadable`
  exclusion, and the running byte total throws.
- 50 000 ZIP entries also bounds the number of distinct files in one package.
- File capture has a 120 s timeout per file and holds the DB transaction open for the whole
  capture. A long export means a long repeatable-read transaction on the coordinator; see the
  prod coordinator connection notes before choosing where the job runs.
- `workspaceExport.ts` and `workspaceFiles.ts` live in `server/src/lib/migrations` but import
  `@alga-psa/co-managed/timeEntryBillingMode` and `@alga-psa/co-managed/attachmentExport`.
  Must resolve in a CE build for the export to ship in CE.
- Import jobs enqueue through `initializeJobRunner()` + `getJobRunner().scheduleJob('migration_apply', …)`
  and claim state before scheduling (`migrationActions.ts:256`). Handler registration lives in
  three places: `server/src/lib/jobs/registerAllHandlers.ts:492`, `server/src/lib/jobs/index.ts:156`,
  `ee/temporal-workflows/src/activities/job-activities.ts:41`.
- `/api/migrations/` is allow-listed in `server/src/middleware.ts:198` for session auth
  (no API key), so a new route under it inherits that.
- Uploaded import packages are stored through `StorageService` (`packageFile.ts`); retention
  constants are in `AMP_RETENTION`.
- `import_export:manage` goes to the Admin role only (`20251102090500_add_import_permissions.cjs`);
  Dispatcher gets read.
- New tenant tables: tenant in PK, distributed, no RLS (dropped schema-wide in `20260509`).
- The earlier AMP plan (`docs/plans/2026-08-25-alga-migration-package-amp-plan.md`) renamed the
  page to "Imports & Exports" and listed "Alga → AMP export for the v1 entities" in Phase 5
  with no UI. The co-managed plan
  (`docs/plans/2026-11-28-amp-replaces-co-managed-portable-export-restore-plan.md`) built the
  workspace catalog and ZIP container this plan reuses.
- Leftover copy in `server/public/locales/en/msp/settings.json` under `importExport`:
  `export.comingSoon` and a description promising "automated data flows".

## Commands / Runbooks

- Validate a produced package: `npx alga-migrate validate <file>.amp` (see `docs/reference/amp/cli.md`).
- Workspace DB suite needs a disposable database named `amp_*_test`
  (`docs/reference/amp/workspace-import.md`, "Developer validation").
- Regenerate OpenAPI after adding the download route: `alga-openapi-sync` skill.

## Links / References

- `server/src/lib/migrations/AmpExportService.ts`, `workspaceExport.ts`, `workspaceFiles.ts`,
  `workspaceMapping.ts`, `packageDownload.ts`
- `ee/server/src/lib/co-managed/ampExportHandler.ts`, `server/src/lib/co-managed/ampExportAuthorization.ts`
- `server/src/components/settings/migrations/MigrationsWorkspace.tsx`, `MigrationJobsHome.tsx`
- `server/src/app/api/migrations/export/route.ts`
- `docs/reference/amp/` (spec, data dictionary, security, workspace-import)

## Open Questions

- None blocking. To verify in implementation: `@alga-psa/co-managed/*` helper imports build in CE.

## Implementation notes (2026-12-08)

Shipped in twelve commits on `feature/amp_export`, one per commit group.

- Format version is **2.2.0** with `supportedMinor: 2`, as the approved plan
  directs: 2.1 was already spent on `tickets.source_ticket_number`.
- `files.csv` was already taken: `files` is a workspace entity, so its CSV is
  the file records, extended with `path`, `sha256` and `byte_size` when files
  are included. The complete byte index (including conversation attachments
  that belong to a comment rather than a file record) is `attachments.csv`,
  which collides with nothing because `attachments` is an auxiliary table.
- "Invoice tax lines" have no native table in this schema: tax travels on
  `invoice_charges` (`tax_minor`, `tax_rate_percent`, `tax_region`) and the
  catalog side is `tax_rates` + `tax_rate_components`.
- Contract-line amounts (`overtime_rate`, `custom_rate`) are `number`, not
  `money`: Alga's contract tables carry no currency column, and a money field
  must be denominated (`AMP_MONEY_CURRENCY_SOURCES`). Mixed native storage —
  `contract_line_services.custom_rate` is bigint minor units,
  `contract_line_service_configuration.custom_rate` is `decimal(10,2)` — is a
  second reason not to claim minor units there.
- Billing entities are **carried, not applied**: `MigrationDomainApplier`
  records them as skipped with `CARRIED_NOT_APPLIED`, no applier exists for
  them, and `time_records.contract_line_package_record_id` is a deferred edge.
- The two new tables joined `tenantTableMetadata` (required by `tenantDb`), the
  deletion manifest + its golden count, the Temporal deletion-order literal and
  the FK snapshot (our rows only — a full `--fks` regeneration would have
  pulled in ~50 unrelated routes' worth of pre-existing drift).
- `docs/openapi/route-inventory.*` got our route by hand for the same reason;
  `sdk/docs/openapi` and the MCP registries were then regenerated by their
  generators (the inventory is what the OpenAPI backfill reads).

## Review follow-up (2026-12-08, second pass)

Nine findings from the implementation review, all addressed:

- **A package this branch produced could not be imported.**
  `time_records.contract_line_package_record_id` is a deferred edge into the
  carried-not-applied billing domain, and `finalizeDeferredReferences` demanded
  an identity mapping that `CARRIED_NOT_APPLIED` never writes — every import of
  a tenant with billable time died in finalize, after creating records but
  before binding attachment bytes. Deferred edges into billing targets are now
  skipped (`deferredReferencesToApply`), and the spec suite asserts the
  invariant in both directions: such an edge must be deferred *and* optional,
  and finalize must never wait on one.
- **`time_records.tax_percentage` mapped to a column that does not exist**
  (`time_entries` has `tax_rate_id`). AMP 2.2 carries
  `tax_rate_package_record_id` instead — a deferred reference to the `tax_rates`
  record whose `percentage` the export already includes. This also removed the
  false "does not provision fields tax_percentage" exclusion that appeared on
  every export.
- **Co-managed output changed.** The billing-domain exclusion row is gone: a
  profile that withholds billing simply does not read it, so that export's
  record content and declared exclusions are what they were. (The manifest's
  `format_version` and the additive `time_records` columns do move with the 2.2
  bump; that is what "additive" means in `AMP_ADDITIVE_COLUMNS`, and a 2.1
  reader keeps working.)
- **Preflight promised creates apply would skip.** `planEntity` plans a staged
  billing entity as carried, a "Carried, not created" column shows it, and one
  `BILLING_CARRIED_NOT_APPLIED` warning states the total.
- **Recovery could fail a live export and orphan its artifacts.** A running
  export heartbeats its row every minute (nothing was written during the whole
  write phase), and `complete()` now reports whether the row was still ours —
  a worker whose row was ended under it deletes its own artifacts, which
  retention would never have swept.
- **Artifact deletion published `DOCUMENT_DELETED`** for something the upload
  side never announced as a document. `StorageService.deleteSystemArtifact`
  deletes the object and the `file_stores` row without the event.
- **Negative money became text in CSV.** The decimal column is written through a
  `CsvNumber` marker, so `-5.00` stays a number; only user text is neutralised.
- **The estimate said "fits" when storage would refuse the artifact.** It now
  measures against `min(AMP packageBytes, provider maxFileSize)`, and an
  oversized artifact fails with a sentence naming both numbers.
- **English prose on translated screens.** Every exclusion carries a code and
  its values (`signals.onExclusion` for the extractor, stable package ids for
  the producer-level ones), `exportExclusionDetailMessage` renders it from
  `importExport.export.exclusionDetails.*` in all 11 locales, repeated
  statements collapse with a count, and progress/estimate/limit numbers are
  formatted and entity-labelled. The package keeps its English `detail`: that
  is package content.

Also: an expired export keeps its artifact inventory (size and digest) so the
history still says what it contained; only the bytes go.

## Review follow-up (2026-12-08, third pass)

Six findings; (a)–(d) were the ones the review required.

- **(a) Retention deleted nothing.** `StorageService.deleteSystemArtifact` resolved
  its tenant from async context, and the maintenance fan-out calls its handlers
  with none (`createTenantKnex(tenant)`'s `enterWith` does not survive the awaits
  in between), so every delete threw "tenant context not found", the failure was
  swallowed, and the row was marked `expired` regardless — a full copy of the
  book of business left in object storage forever while the screen said it had
  been deleted. The tenant is now a parameter and the delete establishes the
  context itself; a row that is already gone is reported, not thrown; and
  retention only marks a row `expired` once its bytes are provably gone, so a
  failed delete is swept again (the download route already refuses anything past
  `expires_at`). Tested both in the sweep and in the storage package.
- **(b) A contract line had no contract.** `contract_lines` now carries an
  optional `contract_package_record_id` (native `contract_id`, empty only for a
  reusable template), which also gives `contract_lines.csv` a `contract_name`
  column. Nothing else in the package restored that edge.
- **(c) One `custom_rate`, two units.** `contract_line_services.custom_rate` is
  native bigint minor units; the configuration table's column of the same name
  is decimal currency units. The former is now `custom_rate_minor`, and the data
  dictionary states both units.
- **(d) An oversize attachment turned files off.** The estimate counted files
  over `attachmentBytes` as an exceeded limit, so one 101 MiB file produced a
  destructive "export records only and the export will fit" alert and switched
  Include files off — a records-only export of the whole business. That limit is
  routed around by the exporter (the file is excluded and declared), so it is
  now a notice; `summarizeTenantExportLimits` splits the two kinds.
- **(e) English failure prose on a translated screen.** The row stores
  `error_code` + `error_values` beside the English sentence, and
  `exportFailureMessage` renders `importExport.export.failures.*` in all eleven
  locales. An unrecognised failure reads as a localized sentence with the
  server's words kept beside it as technical detail.
- **(f) "Run again" did nothing in the detail view.** It was wired to the back
  handler; it now asks the list to open the new-export dialog (one estimate, one
  dialog for both surfaces) and appears in the same states the history row
  offers it in.

Also from the review's §2, not one of the six: the tenant-owner profile carries
the exporting tenant's own `organization_private` conversation files (it owns
that store), but the package still declared the co-managed "MSP-private stores
excluded" statement, which made the export's own account of what it withheld
untrue. `declareOwnStoreContent` replaces that statement, for the non-redacting
profile only, with `cross-tenant-stores-excluded` — what is actually withheld is
another tenant's stores, authorizations and provider state. The co-managed
export's exclusions are untouched.

### Flags and test accounting

`implemented` is now set in `features.json` / `tests.json`. It means "an
automated test in this repo asserts this behaviour". Deviations worth knowing:

- F060 stays false: the OpenAPI half shipped, the public "Export your data"
  guide lives in the nm-store website repo and is not written.
- T002, T003, T033, T037, T038 are marked true although the plan labelled them
  DB/Integration: they exercise the real repository, recovery and retention code
  against the sqlite-backed knex fixture (same partial unique index, same
  `tenantDb` scoping), not Postgres/Citus.
- T049–T053 and T055–T059 are the new jsdom suites
  (`tenantExportUi.test.tsx`, `tenantExportWorkspaceView.test.tsx`).
  T054 (auto-refresh of a running row) is still unwritten.
- T061, T062, T079 are new source/locale/docs gates
  (`tenantExportSurfaceConventions.test.ts`).
- T068 stays false: `billingContractShape.test.ts` asserts the contract edge,
  the service membership and the charge totals of a contract through the real
  mapping and reference reconciliation, but not against a seeded database.
- Everything still false needs a provisioned runtime (a workspace DB, a worker,
  the HTTP route) or is the import round-trip.

### Validation run

- `server` typecheck clean (needs `--max-old-space-size=12288`), eslint clean
  on every touched file, `migration-lint` clean.
- Unit suites: `server/src/test/unit/migrations` + `jobs` + maintenance fan-out
  parity (725 tests), `packages/migration-sdk/tests` (66), the tenant-manifest
  suites in `packages/db`.
- i18n: `validate-translations`, `audit-all`, glossary/audit-tooling/parity
  node tests, `find-untranslated-ui --fail-on-high` all pass.
- Not run here (no provisioned runtime): the workspace DB suite
  (`ampWorkspace.db.test.ts` needs an `amp_*_test` database), the integration
  tests for the runner/retention/download route, the UI tests, and
  `alga-migrate validate` against a package produced from real tenant data.
  The plan's T005-T014, T026-T059, T068-T074 and T077-T078 remain unwritten.

## Review follow-up (2026-12-08, fourth pass)

Five findings, all addressed.

- **(1) Every export carried the previous ones.** A stored artifact is an
  `external_files` row with no `documents` row — the exact shape the `files`
  entity reads — so Monday's two artifacts travelled inside Tuesday's package
  and the estimate promised their bytes; with a 7-day window the eighth daily
  export carried a week of exports until `packageBytes` refused the run. An
  artifact's file row is now marked as product output (`metadata.alga_artifact`,
  written *with* the insert: `uploadStream` no longer stamps metadata in a second
  statement, so there is no window in which the row is unmarked),
  `withholdProductArtifacts` drops those rows from the `files` entity and
  declares how many (`PRODUCT_ARTIFACTS`, copy in all eleven locales), and the
  estimate excludes them from both file queries. The filter is profile-agnostic:
  before this branch no artifact existed, so the co-managed export's output is
  unchanged in practice.
- **(2) A package this product produced would not import.** Every tenant is
  seeded with `document_default_folders` rows for `contract` and `quote`, kinds
  `DOCUMENT_TARGET_TYPES` does not classify. The tenant-owner profile carried
  them with their bare native kind and `workspaceAppliers` only reverse-maps AMP
  entity names, so each one failed as 'Unsupported document folder rule kind'.
  An unclassified kind now travels namespaced (`native:contract`) and
  `folderRuleEntityType` — the resolution the applier uses — restores the
  producer's value, while a kind that is neither AMP's nor namespaced is still
  refused. `kind` stays free text, so no format-version surface moved; the
  namespace is documented in the data dictionary.
- **(3) Artifacts orphaned by a dead worker.** `complete()` was the only writer
  of the artifact list and `fail()` blanked it, so a pod restart during the CSV
  phase left the uploaded `.amp` — a full copy of the book of business — in
  object storage with no row naming it and no sweep selecting it (`expireTenantExports`
  read `completed` only, and `storeArtifact` uploads outside the file-upload
  session the storage recovery sweep reads). The row now learns of an artifact
  as soon as its bytes exist (`recordArtifact`), an ended export keeps that
  record, `releaseArtifacts` leaves exactly what storage refused to delete, and
  retention sweeps a `failed`/`cancelled` row's leftovers on its first pass
  (there is no expiry to wait for), clearing the list only once the bytes are
  gone. Those leftovers are not an inventory, so the history size column and the
  detail Artifacts card render for `completed`/`expired` only
  (`exportArtifactsAreContent`).
- **(4) `CARRIED_NOT_APPLIED` was English prose.** It is now the
  `RECORD_CARRIED_NOT_APPLIED` code with copy in all eleven locales, which the
  existing `MIGRATION_MESSAGE_CODES` locale gate keeps complete. No legacy
  mapping: the carried path ships in this branch, so no stored outcome holds the
  old sentence.
- **(5) Auxiliary tables had no label and no file.** `rowCounts` names every
  table of the snapshot, so `custom_field_values` and `package_diagnostics` read
  as raw snake_case beside translated entity names — and the CSV bundle wrote no
  file for them, so the card named records the artifact did not contain.
  `MIGRATION_AUXILIARY_LABELS` labels them (all eleven locales, gated by the
  surface suite against `AMP_ENTITY_TABLES + AMP_AUXILIARY_TABLES`), and the
  bundle writes `<table>.csv` for every non-empty auxiliary table from the
  catalog, with no entity-specific code; `exclusions` and `attachments` keep the
  files they already had.

### Validation run (fourth pass)

- `server` typecheck clean (`--max-old-space-size=12288`); `packages/storage`
  and `packages/migration-spec` typechecks clean; eslint on every touched file:
  0 errors (pre-existing warning kinds only); `lint:migrations` 0 violations.
- `server/src/test/unit/migrations`: 632 passed, 13 skipped. The only failures
  are the four pre-existing `*.db.test.ts` suites needing Postgres on :5472,
  which this worktree has no DB for. `server/src/test/unit/jobs`: 168 passed.
  `packages/migration-sdk`: 68 passed. `packages/storage` provenance: 4 passed.
- New/changed suites: `tenantExportArtifactFiles.test.ts` (5),
  `documentFolderRuleKinds.test.ts` (4), `tenantExportLifecycle.test.ts` (24),
  `csvBundle.test.ts` (18), `tenantExportUi.test.tsx` (16),
  `tenantExportSurfaceConventions.test.ts` (7),
  `billingCarriedNotApplied.test.ts` (7), `migrationMessages.test.ts` (17).
- `npm run test:i18n`: 0 errors, 0 warnings, 81 node tests, no working-tree
  drift (pseudo-locales regenerated).
- Still not run here, as before: the workspace DB suite, a real
  `alga-migrate validate` on a package from live data, the round-trip import
  (where finding 2 lands), Citus up/down, and the runner/retention/download
  route against a live worker — no runtime is provisioned for this card, so the
  export screens are covered by the jsdom suites rather than a browser.

Not changed in this pass, deliberately: an *uploaded* import package (and the
`.amp` built from a spreadsheet) is also an `external_files` row with no
`documents` row, so it still travels as a file in a workspace export. Marking
those the same way would withhold them from the **co-managed** export too, whose
record content has to stay what it was; unlike an export artifact, that case
already exists today. The misleading comment in the upload route — it claimed
`external_files` has no `metadata` column, which stopped being true in
October — now states the real reason.


## 2026-12-15 operator scope amendment

The approved scope is now full Alga-to-Alga transfer in both deployment directions,
including historical billing restoration and reconciliation. F079–F086 and
T080–T087 record the additional acceptance work. Earlier carried-only billing
results apply only to partial imports and do not satisfy full transfer.

Initial inspection: HEAD 4d05d696f9, existing uncommitted export corrections
(invoice charge details, Temporal export timeout, exclusion reporting) preserved.
Fetched origin/main at 2af4ffc725. Its new AlgaPay delivery work must be included
in the outbound-activity safety review. No runtime provisioned; no app/browser
or shared infrastructure accessed. Both direction proofs remain pending.


### Implementation round — compatibility and truthful admission

This round is **not completion of the amended transfer card**. F079–F086 and
T080–T087 remain false because their complete acceptance criteria are not met.

Implemented:
- Merged fetched `origin/main` 2af4ffc725 as 590cbeb2e9, retaining the earlier
  aa0d7ea323 AMP integration. Upstream adds AlgaPay invoice delivery ownership,
  persistence and worker behavior; no upstream changes were replaced.
- Extended writer format is 2.3.0, distinct from main and export-branch 2.2.
  The reader accepts both older column sets. Legacy invoice-charge contract,
  parent and timestamp fields remain readable and hash-preserving. Validation
  cycle checks now ignore absent additive self-reference columns as other
  reference checks do. Tests construct and validate actual ZIP/SQLite packages.
- Preserved and completed the starting worktree corrections: invoice charge
  details/configuration edges, service-price effective dates, recursive CSV
  currency resolution, labels and missing document-target exclusion reporting.
- Committed Temporal export budget alignment as 904d11a205 (server 60 minutes,
  completion wait 65, activity 70, workflow 75). Mock-clock tests cover exports
  exceeding the old nine-minute completion deadline.
- Installation workspace admission rejects populated billing tables before
  target creation. The preflight marks them blocking on engine-owned workspace
  targets, and worker apply repeats the refusal before ledger/native mutations,
  including resumes of older jobs. Partial-import carried outcomes do not prove
  full transfer. The database-owner check and digest/target binding remain.
- Removed the co-managed capability gate from installation admission and its
  CLI; installation authority is independent of co-management and edition.
  Tenant-owner export records an explicit financial-history coverage exclusion,
  localized in all locales. Co-managed exclusions remain unchanged.
- Updated the reference with current transfer limitations, authorized operator
  handoff for supported partial workspaces, recovery and required future proof.

Outstanding implementation (not merely missing tests):
- No full-transfer intent/admission connected to the normal chunked upload,
  background preparation and worker job flow. Normal uploads still cannot mint
  fresh-target provenance. The existing installation command remains a partial
  workspace path, not a full tenant transfer endpoint.
- Billing appliers and financial reconciliation are not implemented. Missing
  wire coverage includes `transactions`, `credit_tracking`, `credit_allocations`,
  `invoice_time_entries` and configuration-specific contract service tables.
  Switching on generic workspace inserts would be incorrect: the identity
  ledger's target_entity_id is UUID while tax_regions.region_code is text;
  composite billing identities and configuration subtypes also need deliberate
  projections and reference resolution. Billable time still has partial-workspace
  operational semantics. These cannot be counted as restored balances.
- No verification of full-transfer activation, absence of financial side effects,
  counts/relationships/attachment hashes or financial reconciliation. Existing
  inactive users and paused workspace policies remain, but do not prove all new
  billing paths are safe.

Final focused verification (271 distinct passing tests; no full suite):
- SDK billing + package: 65 passed, including main 2.2, legacy billing 2.2,
  additive-column omission and future-minor rejection.
- Server: 148 passed across workspaceBillingAdmission (5),
  billingCarriedNotApplied (7), billingContractShape (4), csvBundle (18),
  tenantExportRegistration (3), tenantExportExclusions (15),
  workspaceExportProfile (11), tenantExportSurfaceConventions (7),
  migrationI18n (78). Admission tests use real package files and mocked DB
  authority; they are not end-to-end database or storage proof.
- Temporal forwarding and generic workflow: 16 passed.
- i18n glossary/template tests: 42 passed. Translation validation and locale
  audits: zero errors/warnings. Pseudo-locales regenerated.
- migration-spec and migration-sdk typechecks passed. ESLint: zero errors.
  Full server typecheck could not pass: missing `tedious` module/type declarations
  at packages/migration-sources/src/sql.ts:104 and :401. No dependency workaround
  or fabricated declaration was added. Working diff whitespace check passed.

Runtime evidence gaps:
- Self-hosted → hosted: NOT RUN. Hosted → self-hosted: NOT RUN.
- No disposable runtime/database/storage/job runners were provisioned. No actual
  Settings download/import, real job IDs, restored counts or reconciled balances
  exist for this round. No browser was driven; localhost:3000 was not accessed.
- DB/Citus, real-storage, runner, interruption/resume, isolation and older-reader
  browser proofs remain pending. Existing ampWorkspace.db.test.ts was updated
  but not run; its mocked storage cannot satisfy the real-storage requirement.
- Test temporary files were confined under the worktree via TMPDIR. No containers,
  compose projects, shared databases, scheduled work or background agents created.
  Nothing pushed; CI was not watched.

### Review correction round — export access, fidelity and truthful UI

The amended tenant transfer is **still incomplete**. These corrections address review
findings 2–5 and the size-localization finding, not finding 1. F079–F086 and
T080–T087 remain false. No skipped billing result is counted as a complete transfer.

Upstream: fetched origin/main, still 2af4ffc725, and confirmed it is an ancestor
of this branch. No additional merge was necessary. Existing aa0d7ea323 and
590cbeb2e9 integrations remain intact.

Changes:
- StorageService rejects tenant-export artifacts before generic buffered downloads,
  streams, seekable inputs, metadata reads/replacement or deletion can access them.
  The export route uses a dedicated stream method checking the tenant-scoped file's
  marker, export job ID and artifact kind after its existing permission/state/expiry
  checks. Audit failure destroys the stream without returning bytes. Background
  retention keeps its separate deleteSystemArtifact path and emits no document event.
- CSV attachment path/hash/size projections apply only to the file-byte columns.
  Business paths on document folders, folder rules and software installations survive
  the CSV ZIP roundtrip with includeFiles both enabled and disabled.
- Runner initialization and resolution now sit inside dispatch rollback. Startup
  failures release the queued slot; releaseUnscheduled still preserves a row already
  claimed by a worker.
- History, empty state and format-selection copy in every locale now explain current
  partial-workspace admission and that this release cannot restore billing or a full
  tenant. This corrects the UI promise; it does not fulfill full-transfer acceptance.
- Export size values and units use Intl formatting in the three screens and stored
  failure diagnostics, including pseudo-locale fallbacks. Corrected F065's stale 2.1
  description to the implemented 2.3 writer. Added review regressions T088–T092 and
  updated PRD/security and the workspace reference. Removed CR whitespace from the
  two added route-inventory rows without rewriting the rest of the generated CSV.

Verification (logs under test-results/mc4-review, ignored build/test artifacts):
- 108 distinct server tests pass: CSV (20), dispatch rollback (4), protected download
  (13), size formatting (8), export UI (16), lifecycle (25), surface conventions (7),
  exclusions (15). server.log contains the initial seven-suite pass; final-regressions.log
  contains the updated lifecycle/UI cases and exclusion tests. Repeated tests are not
  counted twice. The initial old-copy UI expectation was corrected before the pass.
- 20 storage tests pass across workflow events/access and artifact provenance. These
  use mocked providers/models; they do not establish live storage or tenant-isolation
  proof. The initial storage command used the wrong working directory and found no
  tests; rerunning from packages/storage passed.
- Translation validation and all-locale audit pass with zero errors/warnings;
  glossary/template checks pass 42 tests. The audit caught and we corrected two Polish
  glossary violations. Pseudo-locales regenerated from English.
- ESLint reports zero errors: server 102 warnings (including two outside-base notices
  for storage), then storage checked under the root configuration with 41 warnings.
- git diff --check origin/main passes.
- Full server tsc --noEmit failed with V8 heap exhaustion at 8 GiB (exit 134), before
  reporting type diagnostics. This is not a successful full typecheck. No full test
  suite, CI polling, production build or browser execution was performed.

Remaining required work and evidence:
- F079: normal chunked upload still has no authorized full-transfer target-provisioning
  flow; existing installation admission is a partial-workspace operator handoff.
- F080: 2.3 distinction and legacy guards exist, but complete transfer capability,
  exclusion and financial-coverage preflight is not implemented.
- F081/F082: financial history and complete billing configuration are missing from the
  wire format; billing worker appliers, composite/text identity support and billable
  time/reference restoration are not implemented. The importer must keep refusing them.
- F083/F084: no full financial/count/hash reconciliation or comprehensive activation
  barrier for billing generation, delivery, payment and accounting dispatch exists.
  Existing inactive users and partial-workspace safety do not fulfill those requirements.
- F085 self-hosted → hosted: NOT RUN. F086 hosted → self-hosted: NOT RUN. No runtime is
  provisioned and neither has an actual Settings download/upload, real job ID, restored
  count, attachment hash or reconciled balance. No new Postgres/Citus, real-worker,
  interruption/resume/isolation or browser proof is claimed. These are implementation
  gaps as well as absent runtime evidence; fixing UI copy does not resolve them.
- F060 nm-store user guide remains out of this worktree and deferred to shipping.

Cleanup: removed the previously untracked server/tsx-503 cache. All new test temporary
files stayed under this worktree via TMPDIR. No resources outside the worktree, containers,
databases, browser sessions, background agents or scheduled follow-ups were created.
No localhost:3000 access, customer-data access or push was performed.

### Review correction round — durable artifact ownership (2026-12-15)

Status: **partial implementation; the amended full-transfer task is not complete**.
Review findings 2–4 and the stale carried-billing recovery copy are corrected.
Finding 1 remains open. F079–F086 and the directional acceptance tests remain false;
these are implementation gaps as well as missing runtime evidence.

Upstream:
- Fetched origin/main at 5e284e33bc and merged it as 3a2728ba63. This includes
  00c1ac6fef, AlgaPay automatic-debit confirmation and reservation handling.
- Reviewed the updated collection-owner resolver, direct-autopay preparation,
  execution/reconciliation and workflow admission, and AlgaPay confirmation path.
  Their collection guards are not an AMP activation barrier. A future full-transfer
  implementation must cover these paths as well as invoice generation, delivery,
  accounting and workflow dispatch. No billing restoration is enabled in this round.

Changes:
- tenantExportJob uses withFileUploadTransaction around each artifact upload.
  StorageService stages path ownership before provider writes. The transaction
  records the artifact on the running export and releases file-upload recovery
  ownership atomically. Missing, foreign or ended jobs cannot claim the upload.
  Interrupted uploads remain owned by the existing upload-recovery sweep even
  without an external_files row. Streams are destroyed on every exit.
- Retention discovers old artifacts missing from the job inventory through their
  tenant-scoped, server-written file metadata, including empty inventories and
  already-expired history. Deletion failures remain eligible for retry. It also
  reconciles dead workers without depending on an administrator opening history.
- Export retention now includes suspended tenants, matching file-upload recovery.
- Unknown failures are logged with export job ID, persisted as safe generic copy,
  and localized on screen. Repository reads redact legacy unknown errors and
  parameters; the UI does not render raw diagnostic detail.
- All 12 locale files and both UI fallback maps now describe carried billing as
  a partial import, preserve the source-installation recovery advice, and require
  billing restoration support for a full transfer. The obsolete claim that carrying
  billing makes the export complete was removed. Pseudo-locales regenerated.
- PRD, features, tests and the AMP reference document these corrections. Added
  T093–T097; they do not satisfy the outstanding transfer acceptance tests.

Verification (logs: test-results/mc4-review-recovery, ignored):
- 104 distinct server tests passed: lifecycle 28, exclusion/failure copy 15,
  export UI 16, maintenance registration 1, upload ownership/recovery 6,
  carried-billing copy 8, download 13, dispatch 4, state 10, runner registration 3.
  The earlier seven-test carried-billing run is superseded by the eight-test run
  and is not counted twice.
- 75 upstream billing tests passed across AlgaPay confirmation handlers and
  invoice collection-owner resolution.
- Translation validation and all-locale audit passed with zero errors/warnings;
  glossary/template tests passed 42 tests. The audit initially found the Polish
  tenant term in two strings; both were corrected to the glossary's organization term.
- ESLint: zero errors, 135 warnings on the ten touched TypeScript files.
- git diff --check origin/main passed. No full suite, CI polling or repeat of the
  previously heap-exhausted full server typecheck was attempted.
- Upload/recovery tests use portable in-memory SQL and a mocked provider, exercising
  the real storage service, upload transaction and recovery code. They prove ordering
  and restart-state cleanup; they do not prove PostgreSQL/Citus lock contention,
  separate-connection commit durability, process-kill recovery or real storage.

Outstanding work, not claimed as complete:
- F079: normal chunked uploads still lack authorized fresh-target provisioning and
  server-owned package/target admission. The existing database-owner service remains
  an installation-only partial-workspace path; no usable full-transfer destination
  flow or full-transfer provisioning handoff has been implemented.
- F080: AMP 2.3 and older-package guards remain, but complete supported-pair,
  capability/exclusion and financial-coverage preflight is not implemented.
- F081/F082: the wire format still omits payments, credits, allocations, transaction
  history and complete billing configuration. Billing worker appliers and their
  identity/deferred-reference restoration are still absent. Carried billing remains
  valid only for ordinary partial imports; the full-workspace refusal is preserved.
- F083: no source/destination count, relationship, attachment-hash or financial
  reconciliation gate has been implemented.
- F084: comprehensive inactive-until-reviewed activation across billing, payments,
  notifications, workflows and accounting dispatch is not implemented. Upstream
  debit reservations do not fulfill this requirement.
- F085 self-hosted → hosted: NOT RUN. F086 hosted → self-hosted: NOT RUN. No runtime
  was provisioned; per the operator instruction no app/browser was driven. There is
  no actual Settings download/import, job ID, restored count/hash/balance or runtime
  interruption/retry/wrong-package/authorization/nonempty-target/isolation evidence.
  These gaps must be addressed before the card can be accepted as a full transfer.
- Original DB/Citus migration, empty-tenant roundtrip and browser acceptance remain
  unverified here. F060's external nm-store guide remains deferred to shipping and
  outside this worktree. No operator actions or production transfers were performed.

Cleanup: test temporaries stayed in this worktree via TMPDIR and were removed by
fixture teardown. No outside resources, Docker containers, databases, background
agents, scheduled follow-ups or browser sessions were created. No localhost:3000
access. Work is committed locally only; no push.

Final upstream check:
- origin/main advanced during the round to 6174503708. Reviewed and merged that
  revision as f025da30f1 after committing the review repairs as 03526f8e8c.
- Incorporated Citus-safe catalog-price staging timestamps, imported-ticket origin
  and migration progress badge fixes. The upstream Citus inventory expands coverage
  but still excludes the AMP pipeline test; that is not live validation of this card.
- Post-merge focused checks passed 117 tests: migration i18n 78, ticket origin 10,
  ticket badge rendering 6, and repeated failure-copy/carried-billing checks 23.
  This adds 94 distinct tests to the 221 above, for 315 distinct passing tests.
  Citus SQL guard and the updated all-locale audit also passed. Logs are
  latest-main.log, citus-guard.log and latest-main-locales.log in the same directory.
- No pending runtime acceptance was marked implemented. The remaining false test
  entries in tests.json are preserved, including original database/runtime cases.
  Full-transfer implementation and both directional proofs remain incomplete.

## Review follow-up — download expiry and failure handling (2026-12-15)

Status: **partial; the amended full-transfer implementation is still incomplete**.
This change addresses review finding 3. Findings 1 and 2 remain unresolved.

- Fetched `origin/main`: still `6174503708`, already an ancestor of this branch.
  No further upstream merge was needed.
- `ExportsHome` and `ExportDetail` now derive availability and displayed expiry
  from `expires_at`, with a timer for a Settings view left open. A completed row
  past expiry offers another export before retention changes the stored state.
  Detail copy distinguishes expired access from confirmed deletion of bytes.
- Downloads use a sandboxed frame so the browser streams the attachment directly
  to disk. The route sends errors to Settings using a nonce-authorized script
  without same-origin sandbox privilege. Settings checks the frame window, opaque
  origin and random request UUID; forged/stale messages cannot inject errors.
  No Blob buffering, duplicate preflight download or second audit is introduced.
  API callers without the UI parameter keep JSON errors. Unhandled route failures
  return a generic code, never provider/database diagnostics.
- Added six error translations in all ten real locales and regenerated xx/yy.
  Expired/missing artifacts, changed permission and known route errors render
  localized recovery copy in Settings. Unknown codes use a generic translation.
- Updated PRD, F044/F050, T098 and the AMP reference. T098 covers unit/DOM behavior;
  it does not claim a real-browser download, real storage, or a transfer proof.

Validation:

- 51 distinct focused tests passed: download route 20, expiry 3, export UI 20,
  export surface/locales 8. Initial run passed 50; after adding the locale-key
  test and an additional forged-origin assertion, the affected two suites passed
  all 28 tests. Other suites were not rerun without a code change.
- `node scripts/validate-translations.cjs`: passed, zero errors/warnings.
- `node tools/i18n/audit-all.cjs`: passed, zero untranslated/forbidden/missing keys.
- `git diff --check`: passed.
- No application/browser runtime was started or visited. localhost:3000 was not
  accessed. No external resources, databases or containers were created.

Plan accounting and remaining acceptance:

1. export-jobs-schema: existing implementation retained; T001 PostgreSQL/Citus
   up/down execution remains unverified without an isolated database runtime.
2. export-profile: existing profiles retained; database/content-equivalence tests
   T005–T012, T014, T035–T036 remain pending.
3. csv-bundle: existing writer retained; T023 heap-growth proof remains pending.
4. export-runner: existing runner/registrations retained; real worker/storage and
   process-interruption checks T026–T032/T034 remain pending.
5. retention: existing implementation retained; this change affects availability
   before the sweep, not deletion or stored lifecycle transitions.
6. export-api: fixed streamed download failures and tested authorization/audit
   preservation. Original database API cases T039–T048 remain pending.
7. export-ui: fixed expiry, in-place localized errors and retry availability.
   Real browser acceptance T054 remains pending; no runtime is provisioned.
8. i18n-docs: all locale changes and AMP reference updated. F060's nm-store guide
   remains deferred until shipping outside this repository; T063 remains pending.
9. billing-spec: existing AMP 2.3 and legacy compatibility retained. This is not
   full-transfer capability preflight or financial-history coverage.
10. billing-export: existing 13-entity billing export retained; database billing
    reconciliation/export cases T068–T074 remain pending.
11. billing-surface: CSV display and ordinary partial-import behavior retained.
    The amended requirement for restoration is NOT implemented; T077 is pending.
12. F079: normal upload still cannot provision an authorized fresh target with
    package-bound server provenance. The database-owner service remains a partial
    workspace operator path, not a usable full-transfer destination flow.
13. F080: complete capability/exclusion/version-pair preflight is not implemented.
14. F081/F082: the transport still lacks payments, credits, allocations,
    transactions and complete billing configuration; native billing appliers,
    identity and deferred-reference restoration are not implemented. Removing the
    rejection would lose financial history, so the existing refusal remains.
15. F083/F084: financial/count/hash reconciliation and a comprehensive activation
    barrier across generation, dispatch, payments and accounting are absent.
16. F085 self-hosted → hosted: NOT RUN. F086 hosted → self-hosted: NOT RUN.
    Required restoration is unimplemented and no disposable application, storage,
    database or job-runner runtime is provisioned. There are no new package hashes,
    job IDs, restored counts or balances to report. No production/shared runtime
    was used to manufacture evidence. T080–T087 remain false.

F079–F086 remain false; the amended task must not be marked complete. In total,
49 of 98 planned tests remain unimplemented. The absence of runtime proof is a
separate gap from the missing transfer implementation, not an excuse to mark the
implementation done. Preserve the source/package and existing safety checks until
those paths and both directional proofs are actually implemented and validated.

## Review follow-up — bounded core reads and action copy (2026-12-15)

**Incomplete amended task.** Review findings 4 and 5 are fixed. Findings 1–3,
F079–F086 and both directional acceptance proofs remain incomplete. The code
repairs below do not implement full tenant transfer and do not justify removing
the billing refusal. Missing runtime evidence is separate from missing code.

Upstream:

- Fetched origin/main at `1a7f5507d0` and reviewed its changes since
  `6174503708`: browser candidate-image publication/handoff and execution-evidence
  workflow changes, no new AMP schema, destination admission or billing appliers.
- Merged as `a563314cc2`. Kept the existing upstream AMP merge and older-reader
  compatibility. No push or CI polling.

Implementation:

- `AmpExportService.ts`: all six core extractors now read sequentially in unique
  keyset pages of at most 1,000 native rows under the existing repeatable-read
  transaction. Only mapped rows accumulate. Every extractor enforces the same
  500,000-row writer ceiling used by estimates, using a bounded overflow probe
  and `WorkspaceExportLimitError` naming the core entity and limit. Cancellation
  is checked before and after reads; progress is cumulative across core entities.
  Existing field mapping, historical timestamp precision and tenant predicates
  remain intact. Workspace/file extraction follows the same snapshot as before.
- `NewExportDialog.tsx`: Start requires a successful estimate and a selection that
  fits. Record overages block AMP and CSV even with files off; a file-only overage
  permits records only. Failed estimates stay blocked. Closing/reopening discards
  stale estimates and ignores late responses from the previous request.
- `migrationUi.ts`: export action fallbacks no longer surface unknown exception
  messages (including unmasked `Failed to fetch`). Known failures keep translated
  copy; masked errors keep support references. Existing ordinary-import diagnostic
  behavior is unchanged. This covers list/detail/estimate/start/cancel callers.
- Updated PRD, F011–F013/F047/F057, added T099–T100 and updated the AMP reference.
  No pending transfer feature or original runtime test was marked implemented.

Validation:

- 139 distinct tests passed across six focused suites: core SQL paging/signals
  16, historical export 2, writer budget 1, export UI 29, all-locale action errors
  13, existing migration i18n 78. The first run had 138 passes and one new test
  assertion failure: the estimate includes an actual count in its translated
  sentence. Corrected that expected text and reran the affected UI suite: 29/29.
- Three upstream candidate-image handoff tests passed (142 distinct tests total).
- Translation validation and all-locale audit passed with zero errors/warnings;
  `git diff --check` passed. Logs: `test-results/mc4-review-core-actions/`.
- SQL regression fixtures use connectionless in-memory SQLite, not PostgreSQL or
  Citus. The public snapshot cancellation tests stub the transaction callback to
  test signal wiring; they assert but do not prove MVCC isolation. The 1,001-row
  fixture budget exercises real query boundaries without allocating 500,000 rows;
  the separate existing budget test verifies the production constant is 500,000.
- No full build/typecheck, full suite, process-heap proof or real storage/worker
  interruption test was run. No browser/app was started or visited. No access to
  localhost:3000, production, shared Postgres or live customer data.
- Focused Vitest temporaries were directed inside the worktree and the directory
  is empty after teardown. The upstream handoff test used its own OS-temporary
  `image-handoff-*` fixture (without the required slot suffix); its `t.after`
  removed it. No external resources remain. No databases, containers, agents or
  scheduled follow-ups were created.

Plan accounting (existing implementation is not new runtime evidence):

1. export-jobs-schema: existing CE migration and tenant-scoped repository retained.
   PostgreSQL/Citus up/down execution remains blocked by unavailable runtime.
2. export-profile: repaired core budget/progress/cancellation in AmpExportService;
   portable SQL coverage added. Original DB/content-equivalence checks remain open.
3. csv-bundle: existing writer retained, no changes; bounded-heap proof remains open.
4. export-runner: existing runner/storage/recovery/CE and Temporal registrations
   retained; real-worker/storage and process-interruption acceptance remains open.
5. retention: existing cleanup, suspended-tenant fan-out and retry behavior retained.
6. export-api: existing permission, atomic slot, streamed download/audit and recovery
   paths retained; original database-backed API acceptance remains open.
7. export-ui: repaired estimate admission and unknown action errors. Existing expiry
   and streamed download controls retained. Real-browser acceptance is blocked by
   absent runtime and delegated to the pipeline under the operator's browser limit.
8. i18n-docs: fallback behavior tested in all 12 locale dictionaries; AMP reference,
   PRD, features, tests and scratchpad updated. F060 external nm-store guide remains
   explicitly deferred to shipping and outside this worktree.
9. billing-spec: existing AMP 2.3 catalog and legacy 2.2 compatibility retained.
   Complete financial-history transport and capability preflight are not implemented.
10. billing-export: existing 13-entity mappings retained. Payments, credits,
    allocations, transactions and complete billing configuration remain absent.
11. billing-surface: existing generic CSV money columns/partial-import reports
    retained. Superseding full-transfer billing restoration is NOT implemented.
12. Review 1 / F079: normal upload still creates an ordinary job without fresh-target
    provenance. Staging requires that provenance. The installation importer still
    requires owner authority and invokes staging/apply directly; there is no usable
    downloaded-package destination through preparation/preflight/worker execution.
13. F080: existing 2.3 version separation does not implement full capability,
    version-pair, exclusion and unsupported-entity preflight before target writes.
14. Review 2 / F081–F082: missing financial entities/configuration, billing appliers,
    billing identity/deferred references and billable-time restoration prevent
    preservation of balances. Existing refusal is preserved, not counted as restore.
15. Review 3 / F083–F084: no source/destination count/relationship/hash/financial
    reconciliation completion gate or comprehensive billing/payment/delivery/
    accounting activation barrier has been implemented. Inactive users and paused
    workflows alone do not satisfy the required activation controls.
16. F085 self-hosted → hosted: NOT VERIFIED. Required implementation and disposable
    application/database/storage/runner runtime are missing. No downloaded package,
    source/destination job IDs, restored counts, attachment hashes or balances exist
    from a directional proof in this session.
17. F086 hosted → self-hosted: NOT VERIFIED, independently for the same reasons.
    No authorization/nonempty-target/retry/wrong-package/isolation browser matrix
    or disabled-co-management directional acceptance evidence was produced.
18. Review 4: fixed core extraction and Start admission, verified by T099.
19. Review 5: fixed unknown export action localization, verified by T100 and DOM
    tests; ordinary imports and existing download failures remain covered.
20. Operator actions/proposals: none executed. Only repository code, local focused
    tests and local commits; no production transfer or shared-infrastructure writes.

Plan totals: 77/86 features implemented (F060 and F079–F086 remain false),
51/100 tests implemented; 49 original/amended acceptance entries remain false.
These counts describe the ledger, not acceptance of a full transfer. Keep the
source and downloaded packages; do not strip billing or forge target policies to
work around the unsupported restoration.

## 2026-12-16 — financial history and destination preflight

Merged origin/main 687f6d61f9 as 9849083b4f, retaining tenant export and new
attachment deletion tables. The focused shared manifest suite passed 13 tests.
Created disposable container amp-transfer-pg-mc4 and database
amp_transfer_mc4_test; all CE migrations completed. This is a database lane,
not a provisioned app, storage or job-runner runtime. All new feature and
acceptance flags remain false until evidence is recorded below.

Implementation in this round:

- AMP 2.4 adds explicit billing profiles, invoice payments, financial
  transactions, credits, credit allocations and invoice/time links. Invoice
  ownership includes its billing profile. The reader retains 2.0–2.3 and both
  legacy 2.2 shapes. All new entities stay excluded by the co-managed profile.
- Exact minor-unit conversion rejects fractional legacy decimals, unsafe
  integers and nonnumeric values instead of rounding. Optional missing
  financial references now produce exclusions. Provider metadata is not copied.
- `--check-transfer` on the installation script produces a read-only JSON
  preflight: package digest/version/bytes/counts, reader range/limits,
  exclusions, missing destination schema, unsupported entities, recognized
  same-package resume and recovery instructions. This does NOT provision,
  execute or activate a transfer. Current full-transfer capability is false.
- Preparation checks server-owned admitted hashes BEFORE updating the job
  digest; staging checks the bytes BEFORE replacing prior staging. Uploaded
  policy/capability flags confer no authority. Ordinary partial imports retain
  their existing behavior.
- Twelve locale dictionaries, CSV entity labels and reference documentation
  describe the additional transport and its continuing restoration limitations.
- Two existing DB test dependencies were isolated: the snapshot test no
  longer rewrites the immutable resume fixture; disabled-co-management resume
  creates its own target. The original shuffle seed then passed all 17 tests.

Evidence (local reports in `test-results/amp-transfer-mc4/`):

- All CE migrations applied to the new disposable PostgreSQL database.
  No Citus or EE Temporal runtime was provisioned.
- Shared tenant deletion manifest: 13 tests passed.
- SDK billing/package + profile/admission/carried-outcome tests: 89 passed.
- Transfer/preparation/staging/CSV/UI-label/portability suites: 148 unique tests
  passed after correcting the new worker test to assert its persisted failed
  state (nonretryable worker failures deliberately resolve to the runner).
- Workspace DB suite: 17 passed at seed 1797448592256; real PostgreSQL, stub
  storage provider and dispatch publisher. `workspace-db.log` retains the
  initial two order-dependent failures; `workspace-db-fixed.log` is the passing
  rerun. This is NOT real-storage/worker/Settings directional acceptance.
- Total: 267 unique Vitest tests across these focused suites; 10 AMP locale
  checks, translation validation, all-locale glossary audit, spec typecheck and
  diff whitespace check passed. No full build or repository-wide suite ran.
- Financial fixture: one each of billing profile, invoice, invoice payment,
  financial transaction, credit, allocation and invoice/time link. USD minor
  units: invoice 10500; applied credit 1000; completed payment 3500;
  outstanding 6000; remaining credit 1500. A cross-tenant transaction and
  provider tokens did not enter the package. Fractional credit 1500.25 was
  refused. The co-managed package carried none of these billing entities.
- Actual generated source-to-package preflight: AMP 2.4.0, producer
  alga-export@1.0.0, 1270642 bytes, SHA-256
  `2f8b22312104b68f790dc59d5b31fe0016a79b85f727bcfb2db5d399aa9722d4`.
  The report is `preflight.json`; state is blocked. This was generated by the
  export service in a DB test, NOT downloaded through Settings. No directional
  export/import job IDs or restored financial counts exist from this round.

Remaining blockers, not accepted as completed features:

- F079: no normal uploaded-package admission/provisioning and destination UI
  flow with a server-owned fresh-target handoff. The legacy installation
  importer still invokes staging/apply directly, not background preparation,
  reviewed preflight and worker apply. Digest fencing is only one part of it.
- F080: read-only reporting and version separation are implemented, but the
  complete transfer execution flow does not consume the report; version-pair
  execution and an actual older-reader process remain unverified.
- F081: scalar financial history is now transported, but detailed contract/
  service billing configuration, typed transaction metadata/allocation
  history and all balance-affecting links are still incomplete. The explicit
  coverage exclusion remains; do not treat this as a complete backup.
- F082: billing appliers, planner creates, deferred financial references and
  historical commercial-time restoration are NOT implemented. The original
  refusal remains; no skipped billing row is counted as restored.
- F083: no source/destination count/relationship/hash/financial reconciliation
  gate. The source-to-package balance assertions do not satisfy this.
- F084: no complete activation/reconnection barrier. The initial full DB run
  logged attempted ASSET_CHECKED_OUT and ASSET_ASSIGNED publication from the
  legacy quiet-core asset assignment model; the test publisher throws, and
  after-commit hooks swallow the error. Existing suspension/inactive-user
  protections alone do not prove no dispatch. This defect is still open.
- F085 self-hosted → hosted: UNVERIFIED. F086 hosted → self-hosted: UNVERIFIED.
  Missing implementation and no isolated application/storage/job-runner
  deployment prevent the required directional proof. No browser was driven;
  localhost:3000 was never accessed. The operator permits at most one quick
  headless load here, not a directional walkthrough.

Plan accounting:

1–8 retain the existing export schema/profile/CSV/runner/retention/API/UI/i18n
implementation. This round extends generic CSV/entity labels and references;
Citus up/down, actual worker/storage and browser acceptance remain open.
F060's external nm-store guide stays deferred to shipping and outside this
worktree. Steps 9–10 now include AMP 2.4 financial-history transport and
PostgreSQL export evidence; full financial coverage remains F081. Step 11
retains partial-import carried outcomes but does NOT satisfy amended billing
restoration. All operator full-transfer feedback remains open as F079–F086.
No operator production/shared-infrastructure proposal was executed.

Ledger: 77/86 features implemented; 53/102 tests implemented. F079–F086 remain
false. The card is incomplete; do not mark either direction or activation done.

Cleanup completed: removed amp-transfer-pg-mc4 with its database and test role,
and removed the anonymous data volume Docker created automatically. The
automatic volume name did not contain mc4; no such resource remains. Verified
that neither container nor volume exists. No other external resource was
created, and all test scratch files are inside this worktree. No agents,
scheduled follow-ups, production/shared databases or browser sessions ran.

## 2026-12-16 — AMP 2.5 transfer implementation and local evidence

This entry supersedes the 2.4 refusal status above. The local origin/main
reference at `687f6d61f9` is already an ancestor via `9849083b4f`. The
implementation keeps the shared upload, conversion worker, stager, planner,
apply lock, identity ledger, file transactions and recovery. Ordinary partial
imports retain carried billing outcomes. The operator workflow and recovery
commands are in [workspace-import.md](../../../docs/reference/amp/workspace-import.md#transfer-an-alga-tenant-with-billing).

### Download → receiving upload → operator → worker

Synthetic data only. Node 25.8.1, PostgreSQL 16.16, 1,464 CE migrations,
local filesystem provider, pg-boss and `FORCE_CAPABILITIES=co-managed:off`.
The disposable `amp-pg-mc4` container and `amp_mc4_test` database were
removed. Local logs under `test-results/mc4-fix/` are ignored by Git.
The export handler and audited GET ran directly in Vitest with stubbed session
and permission decisions. The upload service used the real migration-source
session protocol with one final chunk, stored bytes, a fixture-created job and
the real preparation handler and validator. The receiving tenant had no
co-management relationship. The source fixture also exercised private
conversation attachments from an existing relationship.

| Evidence | Recorded value |
| --- | --- |
| Source | `9f4be269-9bdf-4032-8165-da910d89554d` |
| Completed export | `64287df8-3c8e-4c10-8d23-238ecbd54ba5` |
| AMP 2.5.0, alga-export 1.0.0 | `b1c941ad-1e8c-4f0e-b3b0-03959609c4a2`, 1,274,738 bytes |
| SHA-256 verified at download, upload and preflight | `6e438ef6bc96bd0b05313b6a2e1eb1548e3162a526778535ce5afb37d8ae3d73` |
| Receiving account | `178fb11b-01e6-4a76-bf7a-863ef36c6d72` |
| Upload job stopped at transfer_handoff | `da959981-2f01-4147-ba82-71323ac37193` |
| Fresh target | `13353824-692e-48a7-802e-bec3472140ea` |
| Completed migration | `b82139cc-56b4-46b8-a002-e2f0a5c5014c` |
| Runner job | `c8b96f48-46e7-49ca-9bbf-b893aef21133` |
| pg-boss delivery | `a5ff2bd0-77cd-4e14-83e3-af0250a64d45` |

The installation CLI read the uploaded artifact using both receiving IDs.
Preflight returned zero issues. The three exclusions were
`credential-vault-excluded`, `cross-tenant-stores-excluded` and
`provider-state-excluded`. A separate pg-boss worker ran migration_apply.
A separate activation command rechecked the target and recorded activation.
See newcheck.log, newapply.log, newworker.log and newactivate.log.

The reconciled ledger matched 1 organization, 1 contact, 2 tickets, 3 comments,
1 conversation thread, 1 ticket history event, 1 asset, 1 project, 1 phase,
1 work item, 1 document, 3 hashed files including 2 direct attachment links,
1 service and 1 invoiced 60-minute entry. Each of the 20 billing entity types
had one row, including charge detail, profile, payment, credit, allocation,
transaction and invoice/time link. The hourly configuration retained its
15-minute minimum. USD minor units were 10,500 total, 500 tax, 3,500 paid,
1,000 applied credit and 6,000 outstanding. Credit remaining was 1,500.
Tenant currency EUR and client currency CAD survived independently. A native
query after activation found zero active users, auto-invoicing off and the
active assignment restored.

### Recovery and negative cases

- An earlier pg-boss attempt exposed a calendar-date shift on client contract
  start dates. After fixing date handling, job
  `fd636c4e-fc7d-4927-8e47-bba25f5f0936` resumed under runner
  `e69ff063-48cd-4580-b6e4-7c3580abf04d`.
- The final 17-test PostgreSQL run injected a damaged provider read after
  invoices committed. Job `4d440b36-e7d7-47ef-a637-cb0e9d1f77dd` failed
  without a transfer report, stayed suspended and resumed on the original
  package with one row per billing table. Generic suspension release, an
  unrelated existing tenant, another package, unauthorized download/upload,
  a different actor, wrong digest, fractional credit and an altered tax
  amount were refused. The fixture checked tenant isolation, absence of
  provider tokens and no workflow publication. CLI validation of that run's
  download `2811186c-9ea9-4904-8647-c37463099b7a` returned zero diagnostics.
- The archived 2.4 reader from `3752a92cca` rejected the 2.5 upload with
  AMP_SCHEMA_MISMATCH. Preserve the package and upgrade the reader.
- Focused runs passed 216 server tests, 65 SDK tests, 12 Temporal forwarding
  tests, 6 suspension tests and 10 locale checks. Overlapping final reruns
  passed 61 and 103 tests, including T079, recovery and dispatch. Translation
  validation, locale audit, targeted TypeScript diagnostics using the server
  configuration, and git diff checks passed. These counts overlap.

### Open scope

F081 remains incomplete for unsupported commercial data and pricing variants.
The exporter reports exclusions for populated contract line buckets, prepaid
blocks, discounts, unit pricing revisions, issuances and service defaults.
Only allowlisted pricing and credit metadata transfer. Provider connections,
execution state and auto-invoicing require separate review. Reconnection is
an operator attestation. External delivery and accounting systems were not
connected to this fixture. The review gate and quiet paths were exercised
locally. A process kill, live Temporal execution, Citus rollback and complete
outbound integration checks remain unverified.

F085 self-hosted → hosted and F086 hosted → self-hosted remain unverified.
No paired installation runtimes or browser session were provisioned. A local
handler invocation with stubbed authentication is insufficient for either
Settings proof. No browser, production transfer or customer data was used.
F060's external website guide remains deferred. The repository OpenAPI
inventories already include the download route. Ledger after this round
contains 82 of 86 implemented features and 60 of 105 implemented test entries.

## 2026-12-16 — AMP 2.6 review corrections and disposable evidence

Merged origin/main eb9ed5b908 in 31c5aa1205. Both tenant deletion inventory
suites pass with the new AlgaPay tables. c8e8d146f9 protects the export
inventory, cancellation and partial import path. 36bc7cbe3c and 5307b9abc3
cover the extended dictionary, preflight, worker, activation, localization
and regression fixtures.

### Local checks

Node 25.8.1, PostgreSQL 16.16 with 1,465 CE migrations, pg-boss, local
filesystem storage, AMP 2.6.0 from alga-export 1.0.0 and co-management off.
The synthetic source and receiver ran in amp_review_mc4_test. Vitest called
the export job handler and authorized download route with stubbed session
and permission decisions. The response bytes went through a real receiving
upload session, one final chunk and preparation. The receiver stopped at
transfer_handoff without creating domain records. A second database,
amp_dest_mc4_test, received the downloaded file by operator CLI. These
databases shared a disposable PostgreSQL container and the same code.
This demonstrates the local transfer path only.

| Evidence | Value |
| --- | --- |
| Export job | `654540e2-3892-4399-842f-05804fcc06ab` |
| Downloaded package | `b4a5ce8a-2455-4b73-9983-231bbf9136da`, 1,315,698 bytes |
| SHA-256 | `a7290a926fe530e62bc0a8de99674545080954897c18bf72a38e8793b469ed9a` |
| Receiving handoff job | `52ead252-1ef1-47ca-96c6-541b0749d355` |
| Fixture retry job | `28594c75-0a7f-4347-91ce-c622a15a7739` |
| CLI destination | `1a946c70-d94c-417c-88f1-35514a0fbece` |
| CLI migration job | `0482b93b-eaac-49ec-b664-9ef938744a1a` |
| Runner ID | `85379b11-7281-43b8-8839-3a860ec4c3cd` |
| pg-boss delivery | `39de33bb-dcb9-4670-8986-33f8bf9f960a` |

The CLI validator returned zero diagnostics. The archived c37d13073b
reader rejected the file with AMP_UNKNOWN_TABLE and AMP_SCHEMA_MISMATCH.
The new reader validated the earlier 2.5 download
`2811186c-9ea9-4904-8647-c37463099b7a`. For a full transfer, upgrade
both ends and download a new 2.6 package with files.

Read-only preflight returned ready with four exclusions covering credential
vaults, provider state, cross-tenant stores and prior product artifacts.
The schema-only destination copy lacked pg-boss's version row. Initial
runner setup stopped before dispatch. Restoring the disposable source's
pgboss.version data and retrying the same UUID, digest and file reused the
ready job. A separate worker applied it. For application failures keep
the destination suspended, repair the reported cause, repeat the original
transfer command and review the new report. Never substitute an archive,
clear the ledger or force activation.

Reconciliation matched 83 identities across 68 types, including one client,
one location, one contact, two tickets, three comments, one ticket history
record, one asset, one project, one phase, one task, one document, three
verified file hashes and two additional attachment links. All 25 billing
types were populated. Two usage records included one unbilled quantity of
1.25 and one invoice-linked quantity of 2.50. One recurring period retained
its invoice, charge and detail, with the destination schedule key. One
project deposit retained its project, one credit had 1,500 minor units
remaining and one billable time entry retained its invoice link.
USD total 10,500 included 500 tax. A payment of 3,500 and refund of 500
netted 3,000 paid. Applied credit was 1,000 and outstanding was 6,500.
Activation rechecked the report and restored one active assignment. Queries
after activation found zero enabled users, unpaused workflows or clients
with auto-invoicing, and two payment rows.

The database fixture also exercised wrong digest, unrelated target, wrong
package on resume, authorization, tenant isolation, corrupted file reads,
idempotent retry, ordinary carried-billing preflight and apply, and portal
contact ownership with inactive logins. The final rerun included activation
refusals for altered tax settings and refunds and preflight refusal for
unsupported recurring metadata. No upload or apply workflow was published
through the mocked publisher.

### Verification and gaps

- Passed 18 PostgreSQL workspace tests, 265 focused server tests, 90 SDK tests,
  13 shared and 13 EE manifest tests, and 10 AMP locale checks. The final
  database and artifact test rerun overlaps those counts. Translation
  validation, locale audit, targeted TypeScript diagnostics under the
  server configuration and git diff checks passed.
- T001 passed on single-node citusdata/citus:12.1. Both export tables and
  tenants shared colocation ID 1. After rollback only tenants remained
  distributed. Containers amp-citus-mc4 and amp-review-mc4 were removed
  with their databases. Logs are under ignored test-results/review-mc4/.
- F081 remains incomplete for unsupported pricing and aggregate usage
  variants. See the [operator procedure](../../../docs/reference/amp/workspace-import.md#transfer-an-alga-tenant-with-billing)
  for exclusions and recovery. Keep a blocked transfer at the source.
- F085 self-hosted to hosted and F086 hosted to self-hosted are separately
  unverified. Neither paired runtime was provided and browser walkthroughs
  were prohibited. Live Temporal delivery, process termination and external
  notification, payment and accounting integration checks remain open.
  F060 remains external. The ledger records 82 of 86 features and 63 of
  105 test entries implemented.

## 2026-12-16 — AMP 2.6 regression checks

- All 119 focused unit tests passed across `ampExportCoreLimits.test.ts`
  (17), `migrationI18n.test.tsx` (78) and `workspaceTransferPreflight.test.ts`
  (24). The export fixture covers core paging with and without billing.
  The results view now resolves both client tax targets to localized labels.
- Four selected `documentUploadSessions.integration.test.ts` checks passed
  on disposable PostgreSQL 16 using local storage and MinIO. Migration
  source completion and retry published no workflow events. Ordinary
  document completion still published `FILE_UPLOADED`. Both disposable
  containers were removed.
- These checks leave F081's unsupported pricing and usage variants blocked
  at preflight. F085 and F086 still require separate Settings walkthroughs
  on paired installations. Neither runtime was provisioned for this round.

## 2026-12-17 — Review follow-up on the unfinished 2.7 round

The previous commit (`dc450396a6`) was interrupted before its own checks. Its
work was reviewed against each open finding and then run.

Already addressed there, and now proven: payment-reversal identity (spec,
export, apply, reconciliation and the `reversal:` marker), the client billing
cadence (`client_billing_cycles`, `invoices.billing_cycle_package_record_id`),
numbering sequences and inherited tax policy in `workspaces.extension_json`,
price-book ownership and scheduled catalog availability, location billing
details and the client billing contact, the ad-hoc and interaction work-item
kinds, the `REFERENCE_CLEARED` exclusion message with its unknown-code
fallback, audited handoff-archive downloads, and the fenced recovery of a
dispatch abandoned with no runner ID (exercised in the database fixture with a
one-hour-old `queued` row and a rejected late delivery).

Open findings closed in this round:

- Per-client billing policy now travels as `client_billing_settings`: the cycle
  anchor the window reader normalizes against, zero-dollar handling, credit
  expiration and drawdown, prepaid thresholds and the default time-entry
  service. Provider publishing preferences on the same native row are excluded
  as an external account binding. Restored and reconciled through the ordinary
  worker; the integer-array notification days are bound as an array, not JSON.
- The attachments-only package shape is restorable. The staging guard compared
  `validation.rowCounts.attachments`, which the validator never sets — it
  counts entity tables only — so the synthetic-file path stayed unreachable.
  The stager now counts non-file attachments from the reader, and a new
  database case imports a package with no native file rows at all.
- A refused whole-tenant handoff no longer keeps its archive for ever. The
  maintenance sweep deletes the package itself once the source retention window
  closes and clears `source_file_id`, so the audited download route stops
  serving it. An ordinary failed import still keeps its package for retry.
- The estimate no longer charges the package total for files the writer will
  exclude, and it counts the CSV bundle's own entries (one per entity plus the
  manifest, README, exclusion list and file index) against the ZIP-entry limit
  instead of the file count alone.

### Verification

- Workspace DB suite `src/lib/migrations/ampWorkspace.db.test.ts`: 19 passed,
  19 total, on the disposable `amp_mc4_test` database in container
  `amp-review-mc4` (removed afterwards). Includes the full transfer through the
  apply worker with the new settings entity reconciled.
- `src/test/unit/migrations`: 967 passed, 0 failed, 21 skipped across 143 files
  (the two data-dictionary parity cases this change broke were fixed in it).
  Five `*.db.test.ts` files in that directory fail to load with `password
  authentication failed for user "postgres"` against the shared dev database;
  that is an environment gap predating this branch, not a code failure.
- `packages/migration-sdk`: 90 passed, 11 files. `npm run lint:migrations`: 0
  violations, 1 file scanned (no new migration this round). `server` `tsc
  --noEmit`: clean. `npm run test:i18n`: 87 passed, 0 errors, 0 forbidden.
- Not verified: F085 self-hosted → hosted and F086 hosted → self-hosted still
  have no paired runtime and no browser walkthrough; F060's external guide is
  still outside this repository; T023's bounded-heap proof is still pending.
  F081 stays incomplete for the pricing and aggregate-usage variants AMP cannot
  represent — a package declaring them is blocked at preflight before any
  destination is provisioned, never carried as a complete transfer.
  The ledger now records 82 of 86 features and 67 of 109 test entries
  implemented (T106–T109 added for this round's cases).

## Version copy correction (2026-12-17)

The export screens still told an admin to have "AMP 2.6 compatibility" checked
after the writer moved to 2.7 and `FULL_TRANSFER_MINIMUM_MINOR` became 7, so a
transfer prepared on that instruction is refused at preflight. The three strings
(`importExport.export.home.description`, `home.empty.amp`, `dialog.formatHelp`)
now interpolate `{{version}}` from a single `AMP_TRANSFER_VERSION` constant in
`migrationUi.ts`, in all 12 locales with the pseudo-locales regenerated, and a
new case in `tenantExportSurfaceConventions.test.ts` keeps that constant equal
to `2.${FULL_TRANSFER_MINIMUM_MINOR}` and refuses a frozen number in the copy.
F080's stale description and two test descriptions were corrected the same way.

- `src/test/unit/migrations/tenantExportSurfaceConventions.test.ts` (10),
  `tenantExportUi.test.tsx`, `tenantExportWorkspaceView.test.tsx`,
  `tenantExportFormatting.test.ts`: 50 passed, 0 failed.
- `npm run test:i18n`: 87 passed, 0 errors. `server` `tsc --noEmit`: clean.
- Unchanged gaps: F085/F086 directional proofs, F060's external guide, T023's
  bounded-heap proof, F081's unrepresentable pricing variants.

## Restored ticket identity and opening date (2026-12-17)

Review finding: a transfer routes tickets through `applyQuietCore` (every
transfer sets `pauseDispatch`), which wrote `ticket_number: AMP-<uuid>`, never
wrote `entered_at` and ignored the carried `source_ticket_number`. A cutover
therefore re-dated every ticket to the migration timestamp while its restored
comments kept their original dates, and the number a customer quotes existed
nowhere in the destination — even though the destination's TICKET sequence was
restored to continue from the source, and the data dictionary and spec promise
the opposite.

- `apply/carriedHistory.ts`: new `carriedTicketDates`, the ticket model's own
  historical-date invariants applied to a package row (the quiet path writes the
  columns itself, so it has to check what `TicketModel.createTicket` checks).
- `apply/quietCoreApplier.ts`: writes `entered_at` and the normalized
  `closed_at`, warns `TICKET_SOURCE_DATES_UNUSABLE` when the source dates break
  those invariants, and records the source number through the existing
  `recordSourceTicketNumber` (so `SOURCE_NUMBER_CONFLICT` stays a warning).
- `apply/reconcileTransfer.ts`: tickets are now compared on the opening instant
  and the presence of the origin link, accepting only a fallback the record's
  own outcome declared. This also fixes the retained-history report, which
  counted `ticketsWithCreatedAt`/`ticketsWithSourceNumber` as 0 for transfers.
- Docs: `docs/reference/amp/workspace-import.md` states the behaviour and both
  declared fallbacks; PRD FR34 and plan entries F087/T110 record it.

- `src/test/unit/migrations/quietCoreTicketHistory.test.ts` (new, 4 cases) and
  `src/test/unit/migrations`: 973 passed, 21 skipped; the same five
  `*.db.test.ts` files fail to load for want of a Postgres password, as before.
- `packages/jobs` `vitest`: 379 passed, 80 skipped. `tsc --noEmit` clean in
  `packages/jobs` and `server`.
- `ampWorkspace.db.test.ts` now seeds source tickets with an opening instant and
  asserts the restored instant, a reallocated `ticket_number` and the carried
  `T-1` origin link — not run this round (no database password in this
  worktree); unchanged gaps: F085/F086 directional proofs, F060's external
  guide, T023's bounded-heap proof, F081's unrepresentable pricing variants.

## Both directions proved, and the co-managed byte ceiling (2026-12-17)

Review finding: `workspaceFiles` turned the cumulative package-byte ceiling into
a typed `WorkspaceExportLimitError` that the file loop re-raises, so the
co-managed customer-admin download — which has no estimate dialog and no
records-only opt-out — started failing outright for any tenant holding more than
one package of attachments, where it used to deliver the package that fits and
declare the remainder as an `attachment_unreadable` exclusion.

- `workspaceExport.ts`: new profile flag `refuseOverPackageLimit` — false for
  `CO_MANAGED_EXPORT_PROFILE` (deliver and declare, as before), true for the
  tenant-owner profile, which is started from an estimate that names the overage
  and offers a records-only run.
- `workspaceFiles.ts`: the running total raises the typed limit error only under
  that flag; otherwise it throws the per-file error the loop already turns into
  a declared exclusion.
- `workspaceFileLimits.test.ts` (new, 2 cases, SQLite fixture with the package
  limit narrowed) pins both behaviours; `workspaceExportProfile.test.ts` pins
  the flag on both profiles.

F085/F086 directional proof: `src/lib/migrations/ampWorkspaceDirection.db.test.ts`
runs the whole transfer twice across two installations that share nothing —
`AMP_WORKSPACE_TEST_DATABASE` and `AMP_TRANSFER_PEER_DATABASE`, one storage root
each — swapping which one is the source. Each direction seeds an ordinary tenant
(client, contact, ticket with thread and two comments, asset, project/phase/task,
document with real bytes, and the contract, catalog, tax, invoice, charge,
payment, credit and transaction behind its balance), exports it through
`TenantExportJobRepository` + `handleTenantExportJob`, downloads it through the
audited route, and restores it into a fresh tenant on the other installation:
preflight with nothing provisioned, `AmpWorkspaceImportService.importPackage`,
`dispatch` into `handleMigrationApplyJob`, reconciliation, idempotent retry and
activation. The restored tenant is then compared with the source on 19 entity
counts, the ticket's opening instant, asset→contact and task→phase edges, the
attachment's bytes by SHA-256 in the destination's own storage, and currency,
tax, total, paid, applied credit and outstanding (6000 minor units). The hosted
direction additionally goes through the chunked receiving upload — unauthorized
first, then admitted — and asserts the `transfer_handoff` stop with nothing
staged; the self-hosted direction runs with co-management off and relabels the
package to 2.6, which preflight refuses with `TRANSFER_CAPABILITY_MISSING` and
recovery text.

### Verification

- `ampWorkspaceDirection.db.test.ts`: 2 passed, both directions, on disposable
  databases `amp_selfhosted_mc4_test` and `amp_hosted_mc4_test` in container
  `amp-transfer-mc4` (port 35490, 1465 migrations each, container and databases
  removed afterwards). Also passes with the peer unset, where both directions
  restore into a fresh tenant on the single provided installation.
- `ampWorkspace.db.test.ts`: 19 passed, 19 total, on `amp_selfhosted_mc4_test` —
  the co-managed export change does not disturb it.
- `src/test/unit/migrations`: 974 passed, 21 skipped; the five `*.db.test.ts`
  files that need a Postgres password still fail to load (pre-existing).
  `server` `tsc --noEmit`: clean.
- Plan ledger: 87 of 88 features and 70 of 112 test entries implemented (F088,
  T111 and T112 added this round). F081 is recorded implemented: the pricing and
  aggregate-usage variants AMP cannot represent are declared by the writer and
  refused at preflight before any destination exists, which is the behaviour the
  feature asks for.
- Remaining gaps: F060's public guide lives in the nm-store website repo; the
  in-browser walkthrough belongs to the pipeline (no runtime is provisioned for
  this card); the directional proof claims the admitted attempt exactly as
  `dispatch` hands it over and then runs the registered handler in process, so
  delivery through a production pg-boss or Temporal runner is still unproved;
  T023's bounded-heap proof is still pending.

## Round: authored content is not extension metadata (2026-12-17)

The browser check found every export of the card's own tenant failing at
"Running → Failed". The job row's runner metadata said why: `Alga export
produced a non-conforming package: AMP_INVALID_VALUE: Invalid json value for
blocks. | … definition.` ×4. Workspace `json` fields were being measured against
`extensionJsonBytes` (16 KiB) and `extensionJsonDepth` (8). The tenant holds a
17,448-byte editor page and four workflow definition graphs nested 14 deep —
ordinary product data — so the writer's own validator refused the package it had
just built, and the only thing the admin saw was the generic failure sentence.

- `AMP_LIMITS` gains `contentBytes` (4 MiB) and `contentJsonDepth` (64).
  `ampContentFields(table)` names what they govern: the content columns plus
  every `json` workspace field. The extension ceiling is untouched — it exists
  to stop a producer smuggling a payload through a metadata field.
- The validator measures content fields against the content limit and, when one
  is over, says so (`AMP_LIMIT_EXCEEDED` naming the byte count or the depth)
  rather than "invalid json value".
- `exportWorkspaceRecords` drops an optional content field that still cannot
  travel and declares `CONTENT_TOO_LARGE` with the entity and the count, in all
  eleven locales; a required one is kept rather than published empty.

Evidence, in the card's running app at `localhost:3104` (dev server restarted so
the registered job handler picked the change up):
- Export job `eae47677-b542-49c8-a055-d0279700cddb`: `completed`, package
  `00afbf2b-349c-4764-b897-c6fdd6c7489e`, 149 entity row-count keys, two stored
  artifacts (`.amp` 2,777,063 bytes, CSV zip 378,932 bytes).
- Both artifacts downloaded through `/api/migrations/exports/<id>/download`
  (200, `application/vnd.alga.amp+zip` and `application/zip`, attachment
  filenames, audited). The downloaded `.amp` revalidates independently:
  `{ valid: true, diagnostics: [], format_version: "2.7.0", tables: 147 }`.
- `packages/migration-sdk`: 92 passed (11 files), including the new content-limit
  cases. `server/src/test/unit/migrations`: 984 passed, 13 skipped; the four
  `*.db.test.ts` files needing a Postgres password still fail to load
  (pre-existing). `server` `tsc --noEmit`: clean.
  `validate-translations` 0 errors / 0 warnings, glossary 33/33.

## Review round: exposure, limits, re-runnable migration, export in the worker (2026-12-17)

Finding by finding:

1. **Exposure — confirmed and fixed.** `exportArtifactExposure.integration.test.ts` reproduces it:
   on the previous code `addDocument` accepted an export's `file_id` (also as thumbnail or preview)
   and `GET /api/share/<token>` returned the export's bytes. Now the marker check lives in
   `@alga-psa/storage/productArtifacts` (moved from `server/src/lib/migrations/exportArtifacts.ts`)
   and is applied by every path that streams `external_files` without `StorageService`: document
   view, preview, thumbnail, share and share info, video thumbnails, brand logo mail, invoice
   template images, quote confirmation PDF, workflow mail attachments and attach-by-file-id,
   archived inbound mail. `addDocument` and `replaceDocumentFile` refuse marked files and legacy
   migration sources (by upload session or job). The Exports screen receives
   `TenantExportJobView`, which has no `fileId` or runner id. Ordinary sharing is pinned by the
   same test.
2. **64 KiB cut — confirmed and fixed.** `shortenOversizedText` uses the content limit for
   `ampContentFields`, leaves JSON whole, and declares `TEXT_SHORTENED` (11 locales).
3. **Dates — partly wrong as stated.** `invoices.invoice_date`/`due_date` are `timestamptz` on
   both PostgreSQL and Citus: `20250208103014_update_invoice_date_columns` builds its `ALTER`s
   with `knex.raw` and never awaits them, so it changed nothing. The defect is real elsewhere:
   `asset_software.install_date` is a SQL `DATE` behind a `timestamp` field, and the `date` fields
   over `timestamptz` columns (projects, phases, time rules, asset service records) took the local
   day. The exported day now follows the column type. `tenantExportHandler.integration.test.ts`
   runs on Pacific/Auckland, America/Los_Angeles and UTC; the previous code fails it.
4. **Migration — fixed.** Each step checks for its own result (`CREATE ... IF NOT EXISTS`,
   constraints through `hasConstraint`). Stopped after each of its 22 statements and re-run, the
   schema is identical on PostgreSQL (`tenantExportMigrationRerun.integration.test.ts`) and on
   Citus 12.1, where both tables end distributed.
5. **Export in the worker — done.** Handler `@alga-psa/jobs/handlers/tenantExportHandler`;
   repository, recovery and retention in `@alga-psa/jobs/lib/migrations/tenantExportJob`;
   `AmpExportService`, `workspaceExport`, `workspaceFiles`, `csvBundle`, `algaContent` moved
   beside it; `writeAlgaExport` folded into `AmpExportService` so jobs takes no edge to
   `@alga-psa/migration-connectors`. New package edge: jobs → co-managed (conversation
   attachment readers and the billing-mode reader the extractor already used); no new cycle.
   Forwarding, its 65-minute wait and the 70-minute workflow branch are gone. Activity: 2 h
   start-to-close, 2 m heartbeat, 3 attempts, `WAIT_CANCELLATION_COMPLETED`; workflow budget 7 h.
   Replay: real histories of the new workflow, edited to the forwarded options (70 m, no heartbeat,
   one attempt), replay without non-determinism, finished and in flight.
   Lost worker: restart from a new snapshot (attempt number on the row fences every write).
   Memory: estimate-and-reserve before reading (see the doc's Memory section); package sealing and
   validation run in the conversion thread, and staged rows and content canonicalization yield.

Evidence (all on disposable containers `export-pg-mc4`, `export-citus-mc4`, `temporal-mc4`,
`export-redis-mc4`, removed afterwards):

- Built worker (`npm run build` in ee/temporal-workflows, incl. verify:migration-build with the
  export handler added), `scripts/local-temporal-job-worker.mjs` on a private Temporal 1.24:
  AMP-only export `1db5f967…` and CSV-only export `bb57ce7e…` completed (82,321,528 and 65,423,440
  bytes). `kill -9` 15 s into export `063a6e9f…`: attempt 2 started 2 m 11 s later, completed with
  one AMP and one CSV and two stored files. SIGTERM after the first artifact (`ee8cd730…`): same,
  the first attempt's AMP deleted. Admin cancel (`ed003a6f…`) and Temporal cancel (`18f06ae3…`):
  `cancelled`, no files.
- Memory, built handler in `node:22-bookworm` with `--cpus=2 --memory=2g`: 105,010 records
  completed (497 MB peak RSS); 241,509 records completed (674 MB peak RSS, 451 MB heap, longest loop
  pause 1.8 s); 420,010 records with the budget raised to 1,500 MB completed (1,070 MB RSS); ~890k
  records refused `TOO_LARGE` in 3 s at the default budget, and with the guard disabled the process
  died (`FATAL ERROR: Reached heap limit`, exit 133). Before moving sealing to the thread the
  420k-record export held the event loop for 47 s.
- Citus 12.1: export with both formats completed; interrupt + restart, a second active export
  refused, retention sweep and the document refusal all verified through the built handler.
- Smallest change that removes the memory ceiling: page each workspace entity through a keyset
  cursor straight into the staging database instead of `output[entity]`, running reference
  reconciliation as SQL over the staged rows; the CSV writer would then read from the staging
  database. Not done this round, as instructed.

Not changed: on SIGTERM the worker process exits without draining activities (`worker.ts`
`shutdownHandler`), so a redeploy is handled as a lost worker (restart after the heartbeat
timeout) rather than an orderly hand-off.

## Round: this build's own export transfers into this build (2026-12-18)

1. **`user_name` — confirmed, fixed.** All 134 workspace mappings were compared with the slot's
   schema; this was the only wrong column (`handoff_history` is an optional table it lacks).
   `author_package_record_id` (people) now maps to `user_id` and goes through the identity ledger;
   `author_name` is read from that user. It is an additive column in the unpublished 2.7. The
   mapping is shared, so the co-managed package gains the author too and loses its false exclusion.
   The special case that hid the missing column when the table was empty is gone.
2. **Client-less contacts — carried.** `contacts.client_id` is nullable and the product allows it.
   Preflight and the planner each refused them; both now pass, and reconciliation fails if one is
   given a client. `tickets.client_id` and `assets.client_id` are NOT NULL, so those checks stay.
3. **105 unreadable files — an artefact of the clone, confirmed.** 105 of the main tenant's 108 live
   files are not on disk in this slot. Files uploaded through the app round-trip by hash (below).
   Its own package now reports only `TRANSFER_EXCLUSIONS`: those files, the product catalog and the
   other business exclusions it declares.
4. **Found by the proof: managed roles.** The first transfer failed in the worker: the package
   carried the co-managed "Seat Technician" role, whose name `tenantDb` reserves, so the role and
   its 24 grants were refused after the destination existed. Such roles are now withheld and
   declared, and a package still carrying the name is refused at preflight. Preflight accepts the
   new `managed-roles-excluded` statement the way it accepts `product-artifacts-excluded`.

**Database suites.** They could not authenticate because the lane took `.env.localtest`'s port 5472,
another checkout's Postgres. `TEST_DB_PORT` now pins the runner, and the transfer suites have no
default port. In CI, `ampWorkspaceDirection` would have refused the lane's `test_database` name;
fixed. The lane was run here the way CI runs it; CI itself has not run yet. Result on a private
Postgres 16: 8 files, 43 tests passed, including `licenseSubscriptionContext`,
`rmmConditionMigrations`, `usageComments` and `zeroPendingExternalFixedDetailTax`.

**Proof** — one Enterprise installation, synthetic source tenant. Three files were uploaded through
the app's upload API in a signed-in browser; the other records were seeded in the database. Export
from Settings > Import/Export > Exports, run by the Temporal worker; AMP 2.7.0, sha256 `9b6826e67109b655abf3ca7175fee196da19e0f08bffe89bf4a52bd0adb4f8ea`.
`--check-transfer` exit 0, no issues. `--transfer` into a fresh UUID: completed by the worker.

| Compared | Source | Restored |
| --- | --- | --- |
| Clients / locations / contacts (one client-less) | 2 / 1 / 2 | 2 / 1 / 2 |
| Tickets / threads / comments | 3 / 3 / 6 | 3 / 3 / 6 |
| Assets / projects / phases / tasks | 1 / 1 / 1 / 1 | 1 / 1 / 1 / 1 |
| Documents / document links / files | 3 / 2 / 3 | 3 / 2 / 3 |
| File sha256 (`runbook.txt`, `notes.md`, `diagram.pdf`) | `4b5866d2…` `e04ef49f…` `c814910d…` | identical |
| Contract / assignment / line / service / configuration | 1 each | 1 each |
| Tax region / tax rate / service / service price | 1 each | 1 each |
| Invoice / charge / payment | 1 each | 1 each |
| INV-000412 total / tax / paid / outstanding (USD minor units) | 10500 / 500 / 3500 / 7000 | 10500 / 500 / 3500 / 7000 |
| Workflow history (action, states, time, author) | 4 | 4, as audit evidence |
| Permissions | 310 | 310 |
| Roles / role grants | 10 / 655 | 9 / 631 (the managed role and its 24 grants) |
| Users | 1 | 2 (plus the inactive import actor) |
| Boards | 1 | 2 (plus the import's holding board) |

Exclusions on that package: credentials, provider state, other tenants' stores, 2 earlier export
artifacts, 1 managed role. The same `--transfer` again: `completed`, `resumed: true`, every compared
value unchanged. The target stays suspended for review with no active user; activation was not run
in this proof (the database suites cover it).

**Still unverified:** a transfer between two separately deployed installations, and delivery through
a live pg-boss runner.

## Round: workflow attachment tests (2026-12-18)

The export-artifact check in `attachDocumentToTicket` reads the schema and three tables; the stub
transactions in its two unit suites had neither, so six upload-policy tests failed before reaching
the policy. The stubs now answer those reads and the action is unchanged. Three new cases cover the
refusal of a marked export, an unmarked migration upload and an unmarked migration job source; all
three fail when the check is removed. The refusal is not exercised against a real database here.

## Round: billing that was neither carried nor declared (2026-12-18)

1. **Whole tables — confirmed.** The writer named nine tables. Comparing the mappings with the
   tenant table manifest (680 tables) and the migrated schema found the reviewer's list and more.
   `invoice_charge_fixed_details` has a row for every fixed-fee invoice detail, and
   `quote_activities` one for every quote, so declaring them would have refused almost every tenant;
   they are restored. 18 entities were added. `user_type_rates` joins the pricing child rows.
   Everything else is declared by `workspaceTableCoverage.ts`.
2. **Tax rules are not in the manifest.** `tax_holidays`, `tax_rate_thresholds` and
   `composite_tax_mappings` have no tenant column. They are read through the tenant's tax rates, and
   the coverage test also reads `tenantTableMetadata`, which does list them.
3. **Columns — confirmed, and wider than listed.** Also missing: the renewal setup of contract
   assignments, quote section titles, unit codes, adjustment detail, the billing profile on tickets,
   assets, locations and projects, the client's tax id and exemption certificate, and all tenant
   billing defaults except the currency. `declareUncarriedBilling` compares the live schema with the
   mapping on every export, so a column added later is declared even before anyone maps it.
4. **Source ids inside JSON — found here.** `client_billing_settings.credit_eligible_service_type_ids`
   was copied as it stood, so a restored client pointed at service types of another installation.
   The new documents (billed time snapshots, bundles, manual line detail, quote decisions) have the
   same shape. `workspaceJsonReferences.ts` maps them; an identity it does not know is cleared and
   declared.
5. `payment_terms` keep their id, because clients, profiles, defaults and invoices store it as text.

Format 2.7 is still unpublished and was extended in place. A 2.7 package from an earlier build of
this branch lacks the new tables and is refused as incomplete.

**Evidence** (private Postgres 16 `export-pg-mc4`, removed afterwards). The three transfer suites
ran through `run-workspace-db-tests.mjs` on the Community schema: 3 files, 25 tests passed; also on
a Community + Enterprise schema. Unit migrations and settings translations: 1,161. `migration-sdk`
109, `jobs` 397, `test:i18n` 87.

**Not run:** Citus, a browser transfer, and the two gaps already listed above (two separately
deployed installations, a live pg-boss runner).

## Round: repository guards (2026-12-18)

- `packages/jobs` no longer depends on `@alga-psa/co-managed`. Conversation files come from a
  registered source (`shared/lib/conversationFileExport.ts`), loaded in `instrumentation.ts` and by
  the worker's `co-managed-export-files.ts`. The source is not gated on participation: a workspace
  that left co-management still owns its files. Commercial time is read from the `billing_mode` each
  row already carries. Reserved role names come from the managed-role registry in `@alga-psa/db`,
  which `AmpWorkspaceImportService` fills by loading the seat role.
- `workspaceTableCoverage.test.ts` reads the Enterprise manifest as text, because importing it made
  `server` depend on the Temporal worker. Its fixture is exempt from the service-principals guard
  for the same reason as the Citus shape manifest.
- The service-period inventory lists the AMP schema, mapping and fixtures.

**Evidence** (private Postgres 16 `amp-fix-pg-mc4`, removed afterwards): the four failing checks
pass; transfer suites 3 files, 25 tests; export handler 11; `jobs` 397, `co-managed` 731. The worker
build passes, including loading the conversation-file reader under plain Node.

**Not run:** a browser transfer, Citus, two separately deployed installations, a live pg-boss runner.

## Round: history that blocked, and data left behind unsaid (2026-12-18)

1. **Ordinary billing history blocked a transfer: confirmed, and wider than reported.** Besides
   `tax_rate_id`, `message_id`, `time_entry_ids` and `parent_id`, the writers store
   `supersededByQuoteId` (every revised quote), `releasedInvoiceId`, `accepted_by`, `itemId`,
   `salesOrderId` and `adjustmentId`. `workspaceJsonWriters.test.ts` parses the writers and fails on
   a key the exporter does not know. `parent_id` reaches its document through a spread, which that
   scan cannot see; a direct case covers it.
2. **Other business data was dropped unsaid: confirmed.** `uncarriedRecords.ts` groups the tables
   into 12 areas that block and 31 an operator may accept. `UNCARRIED_DETAILS` lists the fields of
   carried records. Purchasing and stock block because they hold money.
3. **Why tags and due dates do not block.** Nearly every tenant has them, so blocking would refuse
   everyone. `--accept-not-carried` makes the loss a decision taken before a destination exists.
4. The list of fields is explicit. A column added later to a table outside billing is not declared
   until someone lists it; only tables and billing columns have a test that forces the decision.

**Ledger.** F085 and F086 are no longer marked implemented, matching T086 and T087. T011, T035, T071
and T074 are marked with the test that proves each. The other older entries stay open: no existing
test was found that asserts all of what they describe.

**Evidence** (private Postgres 16 `amp-cov-pg-mc4`): the three transfer suites on the Community
schema, 28 tests; the billing detail suite on Community + Enterprise, 6; export handler, 11; `jobs`,
397; `test:i18n`, 87. Unit migrations: 1,188 passed, and four `*.db.test.ts` files could not log in
to Postgres in that lane. One browser load confirmed the export dialog text.

**Not run:** a browser transfer, Citus, two separately deployed installations, a live pg-boss runner.

## Round: test isolation and the owed transfer proof, live workers (2026-12-18)

**Tests only, no product change.** `documentActions.update.test.ts` stubs the export-artifact guard
itself, so it passes under the server config and the package's own (39 tests each). The workflow
attachment suite resets its upload sessions and migration jobs in both describes; 20 tests pass with
seeds 20260610 and 1797643247519.

**Transfer suites on Community + Enterprise.** 1,569 merged migrations on a private Postgres 16,
through `run-workspace-db-tests.mjs` with `TEST_MIGRATIONS_DIR` set to the merged directory: 3 files,
28 tests passed. No setup command was refused this time.

**Transfer proof.** Two Enterprise databases, A and B, each with its own storage root, Temporal
namespace and worker. The worker was built from `1ca600fe16`. All on one host, synthetic data.
The exports were started by a script that makes the same repository and runner calls as
`startTenantExport`; the Settings screen, its session check and the audited download were not used.
Then `alga-migrate validate`, `--check-transfer`, `--transfer --accept-not-carried`, and
`--activate-job`, each exit 0.

| | A to B | B to A |
| --- | --- | --- |
| Seed | `ampWorkspaceDirection`, co-managed | `ampWorkspaceBillingDetail`, plus comments and two files |
| Export job | `6d7e4ed9-fa49-4668-95ea-88364e41599d` | `122a4fe3-32b9-4f63-8ba5-4ad6fe04855b` |
| AMP sha256 | `27173e42…c0bade` | `a453660b…a1da759` |
| Migration job | `3e0c3058-e752-401a-a4bf-7ef01bbd7f0d` | `8e084675-c891-4ef4-978a-d9ce261a62fb` |
| Apply runner id | `61701721-f04b-46a7-92b0-b7760dfd6dba` | `c40b92f6-45c9-4c7d-b80f-bb1c39c18095` |
| Records applied, failed | 42, 0 | 67, 0 |
| Tenant tables with equal counts | 33 | 59 |
| File sha256 | 1 of 1 identical | 2 of 2 identical |
| Invoice total / tax / paid / outstanding (USD minor units) | 10500 / 500 / 3500 / 6000 | 10500 / 500 / 0 / draft, not due |
| Credit left, prepaid minutes left | 1500, none | none, 540 |

The comparison read every table with a `tenant` column on both sides, and joined contracts, comments
and replies, time, projects and assets by name; all of those matched. Tables that differ, all expected:

- migration bookkeeping, the origin ticket link, the import actor and the holding board are added
- the export job and its two artifacts stay at the source
- the managed role and its grant, the co-management relationship and live workflow tasks stay behind;
  workflow history arrives as three `audit_logs` rows
- A to B also gains one `checkouts`, `asset_assignments` and `asset_history` row, for the asset whose
  contact the source held only on the asset itself

Declared as not carried in both: the project number, and who opened and closed a ticket.

The same `--transfer` again: `completed`, `resumed: true`, one migration job, and the same hash over
all counts and facts. The other direction's package against the same target: refused with
`TRANSFER_TARGET_NOT_FRESH`, nothing changed. After activation the suspension is lifted and no user
is active.

**Pre-existing failures, for the PR body.** Not caused by this branch and left alone, as the operator
directed; not rerun here: `streamIngest` 256 MiB, `departedClosureVerification`, and `knexfile` under
`NODE_ENV=development`.

**Not run:** two separately deployed installations, a live pg-boss runner, Citus, a browser transfer.

## Round: stored invoice, quote and contract documents (2026-12-18)

1. **A stored invoice or quote PDF blocked a transfer: confirmed.** The exporter treated documents
   with a `source_template_id`, or linked to an invoice or contract, as commercial, and had no
   target for a quote link. They now travel with bytes and link (FR51). AMP already accepts
   `invoices`, `quotes` and `billing_contracts` as `document_links.target_type`, so the format
   version does not change. Folder rules for these kinds keep the `native:` spelling.
2. **Two neighbours of the same fault.** A link to an opportunity blocked even when the operator
   accepted leaving opportunities behind. A link to a deleted record blocked too, and deleting a
   draft invoice leaves such a link behind. Neither blocks now.
3. **Repeated exclusion id: confirmed.** Ids come from a counter instead of the list's length.
4. Render provenance (`source_template_id`, version, locale) is declared under the acceptable
   `documents` details. A request for one specific layout at the destination renders a new PDF.

**Ledger.** T010, T029, T044, T068 and T072 are closed, each naming its test. For T010, T029, T044
and T072 assertions were added. 26 entries stay open; for 23 of them (all but T063, T086 and T087)
no test was found that asserts everything they describe, or the entry is superseded.

**Evidence.** Both new database tests fail on `f67e123f8f` with the reported errors
(`TRANSFER_EXCLUSIONS` statements, `UNIQUE constraint failed`). With the fix, on a private Postgres
16 with Community migrations: the three transfer suites, 30 tests in one run; export handler,
artifact exposure, migration re-run and four unit files, 57; `jobs`, 397. Unit migrations: 1,081
passed and four `*.db.test.ts` files could not log in to Postgres in that lane.
`server` and `jobs` typecheck.

TCP to published Docker ports stalled on this Mac (45 of 60 connects in one sample), so Postgres was
reached through a Unix socket bridged by `docker exec`.

**Not run:** Community + Enterprise schema, a browser transfer, Citus, two separately deployed
installations, a live pg-boss runner.

## Round: current main integrated (2026-12-19)

`origin/main` at `9cf159d562` is merged (108 commits). All four conflicts were in tests.

1. **Custom payment terms blocked a transfer: confirmed.** The new `tenant_payment_terms.sort_order`
   travels as `payment_terms.position` (FR53). Minor 2.7 was never published, so the version does not
   change; a 2.7 package written by an earlier build of this branch lacks the column and is refused.
2. **Thirteen tables without a decision: confirmed.** Twelve block by name, one is bookkeeping (FR54).
3. **Found by the merged suites.** A true-up charge now names its quantity revision (`revisionId`); it
   is cleared like its adjustment. Merging left two `select` fakes in the workflow attachment suite, and
   main's hid the export check; they are one now. `marketplaceWorkflowOccurrences` was missing from the
   alignment inventory on main itself, so that test was already red there.
4. The destination is always the AlgaPSA product; `workspace-import.md` says so.

**Evidence**, on the merged tree, private Postgres 16:

- transfer suites: 30 passed on Community + Enterprise, 30 on Community
- six `*.db.test.ts` files of the unit migrations folder, including the four that could not log in
  before: 21 passed
- export handler, artifact exposure, migration re-run, tenant payment terms: 29 passed
- `jobs` 397, `migration-sdk` 109, Temporal worker table manifest 13; `test:i18n` exit 0
- `server`, `jobs`, `shared` and the Temporal worker typecheck
- browser, on the rebuilt slot app and worker: export `f1290093-086f-4c80-ad5d-f8d9a074caa6` completed
  in two seconds; its downloaded AMP (sha256 `5ad42a43…62916388`, equal to the one on screen), uploaded
  on the Migrations screen, ends with "This package needs a fresh destination…"

**Not run:** two separately deployed installations, a live pg-boss runner, Citus, and the operator's
`--transfer` command after this merge.

## Round: products and quote opportunities (2026-12-19)

`origin/main` at `2822d7d3f4` is merged (19 commits). The one conflict was the service-period
inventory test; both lists are kept.

1. **Products exported as services beside a statement that they are not: confirmed.** They now stay
   out of the tenant-owner export with their prices (FR55). Carrying `item_kind` instead was not
   chosen: the rest of a product (stock, vendors, licence terms) has no AMP field, and a tenant with
   products is refused a full transfer either way. A cleared link to a service on a project, phase or
   task is declared too; before, only billing records said so.
2. **The co-managed export still carries product rows**, as on main: name, description, unit and
   active state, next to the same statement. The plan keeps that package unchanged, so this needs an
   operator decision.
3. **A quote linked to an opportunity blocked a transfer: confirmed.** The link is now an acceptable
   quote detail, "linked opportunity", in all locales (FR56).

**Evidence**, private Postgres 16: the three transfer suites, 31 passed on Community and 31 on
Community + Enterprise; export handler 11; unit migrations 1,089 without its `*.db.test.ts` files; `jobs` 397; `test:i18n` exit 0; `jobs` and `server` typecheck.

**Not run:** a browser check of the new sentence, Citus, two separately deployed installations.

A full transfer still refuses a tenant with products, contract templates or presets, discounts,
materials, custom layouts, bucket usage, purchasing or stock. Many MSP tenants have at least one.

## Round: exclusion wording and new main tables (2026-12-19)

`origin/main` is merged twice, at `0696347e76` (7 commits) and, after it moved during the round, at
`d1463821e3` (74 commits). All conflicts were tenant table counts: 714 in the Temporal manifest test,
684 in the Community one.

1. **Column names inside translated sentences: confirmed.** A cleared link now names the record type
   it pointed at ("the link to “Services” was cleared"). Shortened text drops the field name and is
   one statement per record type, because the screen collapses identical lines (FR57).
2. **`marketplace_renewal_window_rules` had no decision: confirmed.** It is its own area, declared and
   acceptable (FR58). It holds lead times, no money, so it does not join the pricing area that blocks.
3. **The second merge added `report_schedules` and `report_schedule_runs`.** They are one acceptable
   area, "Scheduled reports" (FR59).

**Evidence**, on the second merge, two private Postgres 16 servers:

- transfer suites: 31 passed on Community and 31 on Community + Enterprise; export handler 11; the six
  `*.db.test.ts` files of the unit migrations folder, 21 on Community + Enterprise
- unit migrations, settings, jobs and maintenance fan-out: 1,668 passed without those database files
- table manifests 13 and 13; `test:i18n` exit 0; migration lint clean; `jobs`, `server` and the
  Temporal worker typecheck
- browser, slot dev server after the first merge: an export row holding a cleared link, shortened text
  and renewal rules showed the three English sentences without a column name. The row was temporary.

**Not run:** Citus, a live pg-boss runner, two separately deployed installations.

## Round: time logged with a ticket comment (2026-12-19)

`origin/main` at `ba8c59acc1` is merged (`eda1c1612a`). It added `comment_time_entries`, the link between
a ticket comment and the time logged with it, which had no export decision.

It is its own acceptable area, "Links between ticket comments and time entries" (FR60). The comment and
the time entry both travel, so no balance depends on the link. Carrying it would need a new AMP entity
and format version. In a transferred tenant the comment no longer shows its logged time and the time
entry no longer says "From comment".

**Evidence**, two private Postgres 16 servers:

- transfer suites: 31 passed on Community and 31 on Community + Enterprise; export handler 11; the six
  `*.db.test.ts` files of the unit migrations folder, 21 on Community + Enterprise
- unit migrations and settings: 1,342 passed; `jobs` 399; `test:i18n` exit 0; `jobs` and `server` typecheck
- browser, refreshed slot app and Temporal worker: export `e93c5891-0e08-4747-8e82-7e627d33b086`, of a
  tenant with one linked comment, completed and showed the new line in German, the login's language

**Not run:** Citus, a live pg-boss runner, two separately deployed installations.
