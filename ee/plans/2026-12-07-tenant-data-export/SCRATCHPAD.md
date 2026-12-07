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
