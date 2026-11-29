# AMP replaces co-managed portable export/restore (records, files, all domains)

**Card:** 7d269f5a-47b2-4df7-ac7e-bfe96f5f2010
**Date:** 2026-11-28
**Branch:** codex/seattle-7d269f5a-47b2-4df7-ac7e-bfe96f5f2010
**Depends on:** L7b1 (8c89765e), L7b2 (df290180), L7b3 (6b6b5ea1) — all landed; this card deletes their format.

## 1. Intent

The co-managed portable archive format shipped by L7b1/L7b2/L7b3 is a stopgap. This
card replaces it wholesale with the Alga Migration Package (AMP): one archive format,
one import engine. A co-managed customer admin exports their workspace (records **and**
file bytes) as an AMP 2 package; that package can be restored into a fresh Alga tenant
and read by any other AMP consumer. There is **no backward compatibility**: the old
portable format, manifest, contributor registry and restore path are deleted, not
converted or kept alongside AMP.

This plan records the design decisions, the exact files that change or are deleted, the
work order, the tests that prove the acceptance bar, and the risks. Prior art for the
intended shape is PR #4225 (`feature/amp-replaces-co-managed-portable-export-restore`,
head `2ae6ed5a`); this plan re-derives that shape against current `main`, which has
moved since that PR was cut.

## 2. Verified current state (this branch, off `main` 292280a750)

- **AMP v1.1.0** exists end-to-end: `packages/migration-spec` (SQLite-only contract,
  `AMP_TABLE_COLUMNS` for `organizations`…`vendor_products` + 3 auxiliary tables),
  `packages/migration-sdk` (`AmpSqliteReader`, `AmpPackageBuilder`, `validateAmpPackage`),
  `packages/migration-cli` (`alga-migrate validate|inspect|csv|package`),
  `packages/migration-connectors` (`writeAlgaExport` producer seam).
- **AMP import engine** exists server-side: `server/src/lib/migrations/` —
  `MigrationPackageReader`, `MigrationStager`, `MigrationPlanner`, `MigrationLedger`,
  `MigrationReportService`, the eight `ENTITY_APPLIERS` (`appliers/entityAppliers.ts`),
  `AmpExportService`, `migrationActions.ts`, `packageFile.ts`. Tables are
  `migration_*` (migration `20260825130000_create_amp_migration_tables.cjs`).
- **`AmpExportService`** already exports the six v1 core entities (organizations,
  locations, contacts, tickets, ticket_comments, assets) via `writeAlgaExport`, but it
  reads **pre-extracted** rows with no tenant snapshot, no files, no ZIP, and no
  extended entities.
- **The full portable stack is present and live**:
  - `packages/co-managed/src/portable*` (~40 modules), including the L7b1 contributor
    registry (`portableContributorRegistry.ts` + the per-domain catalogs/exports).
  - `ee/server/src/lib/co-managed/portable*` (export handler, vault export, restore
    seam, restore database/uploads/vault, activation, installation authority).
  - `ee/server/src/lib/credentials/portable.ts` (vault) + `packages/ee/src/lib/co-managed/portableExportHandler.ts` (CE stub).
  - `server/src/lib/portableTemporaryRecovery.ts`, `server/src/lib/jobs/portableRestoreJobs.ts`,
    `server/scripts/restore-portable-workspace.ts`, `packages/types/src/constants/portableRestoreSchedule.ts`.
  - Four restore migrations (`20261102120000`, `20261102120100`, `20261102120200`,
    `20261106000200_create_portable_workspace_activations.cjs`) and their tables.
  - The co-managed export surface: `server/src/app/api/co-management/export/route.ts`,
    `server/src/app/msp/co-management/export/page.tsx`,
    `server/src/components/co-managed/CoManagedPortableExport.tsx`,
    `server/src/lib/actions/coManagedPortableExportActions.ts`.
  - ~45 portable unit/integration tests + fixtures/helpers.

There is **no** AMP ZIP form, no attachments table, no exclusions table, no extended
workspace entities, and no workspace takeover import in this branch — all of that must
be built, per the decisions below.

## 3. Design decisions (settled)

1. **AMP 2.0.0 container is a ZIP**, not bare SQLite: `data.sqlite` plus zero or more
   binary entries at `attachments/<first-two-lowercase-hex>/<lowercase-sha256>`. Entry
   paths are **derived from validated content digests**, so a package never names a
   filesystem path. Directories, links, encryption, traversal, duplicate names and
   unlisted entries are invalid.
2. **Two new allowlisted tables**: `attachments` (an ownership **index** — entity ref,
   `sha256`, `size`, optional `media_type`/`file_name`) and `exclusions` (declared
   `reason` + `detail`). `package_diagnostics` stays separate as producer
   warnings/info and is never a declared exclusion.
3. **Two hashes.** `content_sha256` covers entity tables + `external_identifiers` +
   `custom_field_values` + `attachments` + `exclusions` (manifest and diagnostics
   excluded, so never self-referential). `attachments_sha256` hashes the sorted
   `(sha256, size)` index — one line `"<sha256>\t<size>"` per unique digest — so the
   file set is provable before any file I/O.
4. **Size caps and zip-bomb guard** (count expanded bytes, not compressed): 100 MiB per
   attachment, 1 GiB total expanded and 1 GiB compressed archive, 50 000 ZIP entries.
   Consumers check declared sizes, enforce a running expanded-byte total, and verify
   actual sizes + digests before writing to disk.
5. **One repeatable-read export snapshot.** The producer reads records and file metadata
   in one snapshot; captures each file before releasing the snapshot; verifies size and
   hashes captured bytes; then seals the package. A missing/changed/unreadable object is
   an `attachment_unreadable` exclusion. The manifest export window brackets the snapshot
   and file capture.
6. **Credential vault is EXCLUDED**, not exported: `reason: 'secret'`. Plaintext
   credentials, sessions, provider bindings and connection secrets are never serialized.
7. **Producer registry is deleted.** The L7b1 contributor registry
   (`references/columns/export/retain/validate`) is not ported to AMP. There is one
   extractor map inside `AmpExportService`/`workspaceExport`; it is the smaller core.
8. **Restore = AMP import**, the existing create-only, idempotent stager/ledger/applier
   engine, plus four target policies: `createTargetTenant`, `deactivateImportedUsers`,
   `requireReauthForConnections`, `pauseDispatch`. Imported users stay inactive;
   connections require reauth; workflow/calendar/appointment dispatch is paused; the
   restored tenant is suspended with reason `amp_workspace_review` from creation until an
   operator reviews and resumes.
9. **Extended entities are neutral interchange entities**, not Alga-schema dumps
   (AMP decision record, decision 6). They travel as opaque package identities with
   typed business fields; `workspaceMapping.ts` on the connector side owns the Alga-schema
   mapping. The conformance fixture + `migration-spec` are the semantic catalog.

## 4. Target format — AMP 2.0.0

Updates to `docs/reference/amp/spec.md` and `data-dictionary.md` (also `security.md`):
bump to `2.0.0`; describe the ZIP container, `attachments` and `exclusions` tables,
`attachments_sha256`, the expanded-byte limits, the `amp://` content-reference scheme,
deferred (root-message) references, and the no-conversion stance (AMP 1 SQLite files are
rejected, no path reads them). `data-dictionary.md` adds the workspace entity catalog
(~100 entities, see §6). `security.md` adds the file-stream / zip-bomb / path-safety
posture and the passphrase-free "credential vault excluded" position.

## 5. Spec / SDK / CLI — public contract and package tooling

All in `packages/migration-spec` and `packages/migration-sdk`, driven by the conformance
suite. Format version constant moves `1.1.0` → `2.0.0`; `compatibility.ts` accepts `2.0.x`
only.

- `packages/migration-spec/src/content.ts` (new): content-addressed entry path derivation
  (`attachments/<aa>/<sha256>`), the `attachments_sha256` line protocol, `attachments`
  and `exclusions` row types + reason codes (`msp_private`, `commercial`, `secret`,
  `deferred`, `attachment_unreadable`).
- `packages/migration-spec/src/graph.ts` (new): reference-graph validation, deferred
  (root-message) edges, acyclicity of self-referential hierarchies.
- `packages/migration-spec/src/workspace.ts` (new): the neutral workspace entity catalog
  — `AMP_WORKSPACE_FIELDS` typed field definitions and `AMP_WORKSPACE_TABLES`.
- `packages/migration-spec/src/tables.ts`: extend the allowlist with the workspace entity
  tables and the two new auxiliary tables; extend `AMP_TABLE_COLUMNS` and
  `AMP_ENTITY_REFERENCES`.
- `packages/migration-spec/src/types.ts`, `schema.ts`, `jsonSchema.ts`, `limits.ts`,
  `errors.ts`, `index.ts`: new row types, ZIP-aware canonical DDL/JSON schema, the new
  limits, `AMP_INVALID_PACKAGE_STRUCTURE` and other new error codes.
- `packages/migration-sdk/src/content.ts` (new): attachment read/verify helpers, the
  sorted `(sha256,size)` index hash, expanded-byte guard.
- `packages/migration-sdk/src/temporary.ts` (new): sandboxed temp directory for reading
  packages.
- `packages/migration-sdk/src/markup.ts` (new): the `amp://<entity>/<encoded-id>/<representation>#fragment`
  canonicalization that was `portableMarkupReferences.ts`/`portableRichTextReferences.ts`
  (Markdown/HTML, Tiptap, BlockNote), moved into the SDK so any producer canonicalizes
  local links the same way and discards source request queries.
- `packages/migration-sdk/src/builder.ts`: write ZIP (`data.sqlite` + attachment entries).
- `packages/migration-sdk/src/reader.ts`: read ZIP, verify the entry index, open
  `data.sqlite` read-only with extensions disabled, expose attachment entries.
- `packages/migration-sdk/src/validator.ts`: validate ZIP structure, entry set vs
  `attachments` rows, sizes, digests, `attachments_sha256`, `content_sha256`, reference
  graph (incl. deferred edges), limits.
- `packages/migration-sdk/src/hash.ts`: fold `attachments_sha256` into the canonical hash
  pipeline.
- `packages/migration-sdk/src/conformance.ts`, `index.ts`: expose the new APIs; extend the
  sample package + conformance fixtures to include every workspace entity and an
  attachment, so `checkProducerConformance` proves the semantic catalog.

`packages/migration-cli/src/cli.ts`: `validate`/`inspect` now understand ZIP packages and
report attachment counts/digests. `packages/migration-connectors/src/algaExport.ts`:
`writeAlgaExport` accepts pre-extracted records **plus** an attachment set (path+sha256+size
pairs) and writes the ZIP. `connectwise`/`csv` producers get only the minimal touches
needed to still produce valid `2.0.0` packages.

## 6. Extended (workspace) entities

Add as neutral interchange entities — the AMP 2 semantic catalog — mirroring what the
portable format covered today plus L7b3's domains:

- People and authorization: `people`, `teams`, `roles`, `permissions`, `team_memberships`,
  `person_roles`, `role_grants`, `historical_people`.
- Work catalogs and projects/tasks: `work_boards`, `work_statuses`, `work_priorities`,
  `work_severities`, `work_urgencies`, `work_impacts`, `work_categories`, `projects`,
  `project_phases`, `project_states`, `work_items`, `work_dependencies`, `work_checklists`,
  `work_messages`, `work_reactions`, `work_assignments`, `ticket_assignments`,
  `checklist_templates`, `checklist_template_items`, `checklist_rules`, `work_activity`,
  `handoff_activity`, `project_ticket_links`.
- Operational time: `time_periods`, `time_period_kinds`, `time_sheets`, `time_records`,
  `time_comments`, `time_change_requests`, `time_rules`, `working_hours`.
- Scheduling/calendars/meetings: `calendar_entries`, `business_calendars`, `business_hours`,
  `holidays`, `service_policies`, `service_targets`, `service_policy_settings`,
  `service_policy_alerts`, `service_categories`, `interactions`, `interaction_kinds`,
  `appointments`, `meetings`, `meeting_artifacts`, `availability`,
  `availability_exceptions`, `calendar_assignees`.
- Conversations: `conversation_threads`, `work_messages` (shared), `ticket_reactions`,
  `conversation_files`, `work_reactions`.
- Documents/KB: `document_types`, `document_folders`, `documents`, `document_revisions`,
  `document_text`, `document_blocks`, `knowledge_articles`, `knowledge_relations`,
  `knowledge_reviewers`, `knowledge_templates`, `document_links`, `document_folder_rules`,
  `files`.
- Asset detail + inventory (beyond v1 `assets`): `asset_kinds`, `asset_workstations`,
  `asset_servers`, `asset_network_devices`, `asset_printers`, `asset_mobile_devices`,
  `software`, `software_installations`, `asset_facts`, `asset_changes`,
  `asset_relationships`, `asset_service_records`, `asset_maintenance_rules`,
  `asset_maintenance_records`, `asset_maintenance_occurrences`, `asset_documents`,
  `asset_tickets`, `asset_links`, `contact_phone_labels`, `contact_email_labels`,
  `contact_phones`, `contact_emails`, `services`, `service_types`.
- Workflows: `workflow_definitions`, `workflow_versions`, `workflow_forms`,
  `workflow_form_schemas`, `workflow_task_types`, `workflow_tasks`, `workflow_history`.

The exact column/type/required/deferred metadata lives in
`packages/migration-spec/src/workspace.ts` (`AMP_WORKSPACE_FIELDS`) and the conformance
fixture (`packages/migration-sdk/tests/fixtures/workspace.json`). This is the source of
truth a Draft Implementation agent ports; it is not invented in server code.

## 7. Server-side export (Alga → AMP 2)

Replace the pre-extracted `AmpExportService` body with a real tenant-scoped snapshot +
ZIP writer, and add the co-managed capability-gated surface.

- `server/src/lib/migrations/workspaceExport.ts` (new): the producer. Opens **one**
  repeatable-read transaction over the tenant DB, extracts core + workspace entities and
  attachment metadata, emits exclusions with reasons, and drives `writeAlgaExport`.
- `server/src/lib/migrations/workspaceFiles.ts` (new): file capture — stream each
  referenced object from storage, verify declared size, hash it, stage the ZIP entry; a
  missing/changed/unreadable object becomes `attachment_unreadable`.
- `server/src/lib/migrations/workspaceMapping.ts` (new): Alga-schema ↔ neutral-entity
  mapping (the single extractor map that replaces the L7b1 contributor registry).
- `server/src/lib/migrations/algaContent.ts` (new): Alga-side helpers for content
  (rich-text/`amp://`) references.
- `server/src/lib/migrations/AmpExportService.ts` (rewrite): read the snapshot, keep the
  core-entity extraction, add workspace entities + attachments + exclusions; validate with
  `validateAmpPackage`; produce the ZIP buffer. Keep the six core entities; `products` and
  `vendor_products` remain **not** exported (import-only catalog/price-list semantics, as
  today).
- `ee/server/src/lib/co-managed/ampExportHandler.ts` (new): the co-managed export handler
  that takes the tenant from the session and returns the package stream.
- `ee/server/src/lib/co-managed/ampExportAuthorization.ts` (new): co-managed export-admin
  authorization (replaces `withCoManagedExportAdmin` from `packages/co-managed/src/portableExport.ts`).
- `packages/ee/src/lib/co-managed/ampExportHandler.ts` (new CE stub): returns "unavailable"
  so the page renders absent in CE, never a 500 (base CE-stub pattern).

Package lifecycle: the export is written to a sandboxed temp directory, served as a
streamed download, then deleted; an abandoned package is deleted after a 24h TTL. No
passphrase is involved (the vault is excluded, so there is nothing to encrypt).

## 8. Server-side restore = AMP import

Extend the existing import engine to admit a full workspace into an isolated target
tenant.

- `server/src/lib/migrations/AmpWorkspaceImportService.ts` (new): workspace admission —
  the four target policies (`createTargetTenant`, `deactivateImportedUsers`,
  `requireReauthForConnections`, `pauseDispatch`), tenant-boundary enforcement, and
  package-hash ↔ target-UUID retry binding.
- `server/src/lib/migrations/appliers/workspaceAppliers.ts` (new): domain appliers for the
  workspace entities that map to real Alga domains (documents/KB, projects, time,
  schedules, meetings, conversations, workflow history as inert audit evidence).
- `server/src/lib/migrations/appliers/quietCoreApplier.ts` (new): create-only appliers that
  write records without session-bound `withAuth` actions (same rule as the v1 appliers).
- `server/src/lib/migrations/appliers/contentReferences.ts` (new): resolve `amp://`
  references and inline file/document links through the new tenant's identity ledger;
  unavailable targets become explicit unavailable-content links.
- `server/src/lib/migrations/MigrationStager.ts`: stage attachments into
  `migration_staged_attachments`; validate attachment digests/sizes at stage time.
- `server/src/lib/migrations/MigrationPlanner.ts`: plan the workspace entity phases and
  deferred (root-message) edges in dependency order.
- `server/src/lib/migrations/types.ts`: the new job/configuration types and the four
  policy flags.
- `server/src/lib/migrations/cleanupAmpStaging.ts` (new): expire staged attachment rows.
- `server/migrations/20261106010000_amp_workspace_import.cjs` (new): add
  `migration_jobs.created_target` + `target_policies`; create `migration_staged_attachments`
  (tenant-scoped, distributed, `expires_at`, CHECK `sha256 ~ '^[a-f0-9]{64}$'` and
  `size <= 104857600`); widen `tenants.suspended_reason` to allow `amp_workspace_review`;
  relax `document_associations.entity_type` to a lexical check (both CHECKs NOT VALID,
  validated by `20261128120100_validate_amp_workspace_constraints.cjs`). `down` throws;
  `transaction: false`. The four retired portable tables are **not** dropped in this
  release: the upgrade-order (N-1, blue/green) gate requires that the release still in
  production can keep using its tables. They stay unused and covered by tenant deletion
  until a follow-up contract migration drops them after this release is deployed.
- `server/scripts/import-amp-workspace.ts` (new): the installation-operator CLI that
  creates the fresh target tenant (suspended, reason `amp_workspace_review`), imports
  records + files, and reports the migration job id. Replaces
  `restore-portable-workspace.ts`.

Tenant isolation: a workspace package can only be admitted into a fresh target it created
(or the same target on retry); an existing tenant owned by another package is rejected.
Users are created inactive; workflows/calendar/appointment dispatch is paused; connections
require reauth; nothing auto-activates the tenant.

## 9. UI / route / action — customer admin export

Keep the same co-managed capability gate (`co-managed`, `serves`) and the same route/path;
only the payload changes.

- `server/src/app/api/co-management/export/route.ts`: keep the session/`internal`/capability
  guard; call `handleCoManagedAmpExport`.
- `server/src/app/msp/co-management/export/page.tsx`: render `CoManagedAmpExport`.
- `server/src/components/co-managed/CoManagedAmpExport.tsx` (new): the export form, no
  passphrase fields; native form POST to `/api/co-management/export` streams the `.amp`.
- `server/src/components/co-managed/CoManagedCustomerHome.tsx`: entry link swap.
- `server/src/lib/actions/coManagedAmpExportActions.ts` (rename of
  `coManagedPortableExportActions.ts`): load the workspace name via the co-managed
  export-admin authorization.
- `server/public/locales/*/msp/licensing.json` and `settings.json`: replace the portable
  strings with AMP export strings (all locales incl. `xx`/`yy` keys).

`FORCE_CAPABILITIES=co-managed:off` must produce the same zero-behaviour result as today:
route 404, page `notFound`, action unavailable.

## 10. Delete list (portable format, manifest, restore path, registry)

Delete, do not stub:

- `packages/co-managed/src/`: `portableArchive.ts`, `portableAssetCatalog.ts`,
  `portableAssetExport.ts`, `portableBlobStaging.ts`, `portableContributorRegistry.ts`,
  `portableConversationExport.ts`, `portableCoreExport.ts`, `portableCoreRegistry.ts`,
  `portableDocumentCatalog.ts`, `portableDocumentExport.ts`, `portableDownload.ts`,
  `portableEngagementCatalog.ts`, `portableEngagementExport.ts`, `portableExport.ts`
  (replaced by `exportAuthorization.ts`), `portableFileExport.ts`, `portableMarkupReferences.ts`,
  `portableNativeFilePath.ts`, `portableOperationalCatalog.ts`, `portableOperationalExport.ts`,
  `portableRecordValidation.ts`, `portableRestoreIdentity.ts`,
  `portableRestoreInstallationAuthority.ts`, `portableRestoreUploads.ts`,
  `portableRichTextReferences.ts`, `portableSnapshot.ts`, `portableSupplementalFileExport.ts`,
  `portableTemporaryDirectory.ts`, `portableTransfer.ts`, `portableWorkCatalog.ts`,
  `portableWorkExport.ts`, `portableWorkflowCatalog.ts`, `portableWorkflowExport.ts`,
  `portableWorkflowHistory.ts`, `portableWorkspaceGraph.ts`, `portableWorkspaceManifest.ts`,
  `portableWorkspaceRestoreFiles.ts`, `portableWorkspaceRestoreRecords.ts`. Drop the
  `portable*` re-exports from `packages/co-managed/src/index.ts` and the now-dead
  `co-managed` deps from its `package.json`.
- `ee/server/src/lib/co-managed/`: `portableExportHandler.ts`, `portableRemoteMeetingExport.ts`,
  `portableRestoreInstallationAuthority.ts`, `portableVaultExport.ts`,
  `portableWorkspaceExport.ts`, `portableWorkspaceRestore.ts`,
  `portableWorkspaceRestoreDatabase.ts`, `portableWorkspaceRestoreUploads.ts`,
  `portableWorkspaceRestoreVault.ts`, `portableWorkspaceActivation.ts`, `portableRestoreSeam.ts`.
- `ee/server/src/lib/credentials/portable.ts` + `ee/server/src/lib/credentials/__tests__/portableVault.test.ts`.
- `packages/ee/src/lib/co-managed/portableExportHandler.ts`.
- `server/src/lib/portableTemporaryRecovery.ts`, `server/src/lib/jobs/portableRestoreJobs.ts`,
  `server/scripts/restore-portable-workspace.ts`, `packages/types/src/constants/portableRestoreSchedule.ts`.
- The temporary-file recovery hook and restore registration in
  `server/src/lib/jobs/initializeScheduledJobs.ts` / `registerServerMaintenanceJobs.ts`
  and the schedule wiring in `ee/temporal-workflows/src/schedules/setupSchedules.ts` +
  `ee/temporal-workflows/src/activities/tenant-deletion-activities.ts` (portable branch only).
- Tests and fixtures: all `server/src/test/**/coManagedPortable*.ts`, the
  `server/src/test/integration/coManagedPortable*` cases and fixtures, the
  `server/src/test/unit/product/portableRestore*` tests,
  `ee/temporal-workflows/src/schedules/__tests__/setupSchedules.portable-restore.test.ts`,
  `server/src/test/helpers/coManagedPortableCatalogColumns.ts`.
- Docs: `docs/plans/2026-10-26-cm-l7b1-plan.md`, `docs/plans/2026-10-26-cm-l7b2-plan.md`,
  `docs/plans/2026-10-26-cm-l7b3-plan.md`, `docs/plans/*/L7b1-portable-export-engine.md`
  (the manifest charter), and any portable references in `docs/reference/amp/README.md`.

The four historical portable migrations remain in `server/migrations/` (never rewritten);
their tables stay (unused) through this release and are dropped by a later contract
migration once no deployed release references them (expand/contract, upgrade-order gate).

## 11. Work order

1. **Spec + SDK + CLI (contract first).** §5 and §6. Green conformance/sample/validation
   tests before any server code.
2. **Delete the portable surface.** §10, leaving the repo compiling and the capability-gated
   surface absent. This is a delete-only commit so the "no portable code left" test is
   provable at a clean boundary.
3. **Server export.** §7 (snapshot, files, mapping, `AmpExportService` rewrite, handler,
   CE stub, route/page/component/actions, locales).
4. **Server import = AMP import.** §8 (stager attachments, workspace appliers, target
   policies, migration, CLI script).
5. **Docs.** §4 + `docs/reference/amp/workspace-import.md` + `docs/architecture/amp-decision-record.md`
   (record decisions 1–9).
6. **Round-trip + retired-surface tests.** §12.

## 12. Tests and demonstrations

- **Conformance (SDK):** `packages/migration-sdk/tests/workspace.test.ts` asserts every
  workspace entity in `AMP_WORKSPACE_FIELDS` has a fixture row and validates; `content.test.ts`
  and `temporary.test.ts` cover the ZIP entry/digest/temp logic; `package.test.ts` covers
  ZIP round-trip and the two hashes; `security.test.ts` adds a zip-bomb / oversized-entry /
  bad-entry rejection case each.
- **Server round-trip (Postgres):** `server/src/lib/migrations/ampWorkspace.db.test.ts`
  (isolated disposable `amp_*_test` DB, schema-only, no app server): export a synthetic
  tenant (records + files) → import into a fresh target → assert records recreated, file
  bytes match, users inactive, tenant suspended, retry idempotent (same job reused, no
  duplicates), cross-tenant admission rejected. Run via `server/vitest.amp-workspace.config.ts`;
  the existing pipeline suite via `server/vitest.amp-existing.config.ts` stays green.
- **Round-trip + file-byte equality:** the `workspace-import.md` documented CLI flow —
  `alga-migrate validate`/`inspect` the exported package, then
  `scripts/import-amp-workspace.ts --package … --tenant <fresh>` and compare storage object
  hashes to fixture payloads.
- **UI/gate:** `server/src/test/unit/product/coManagedAmpExport.test.tsx`,
  `coManagedAmpExportGate.test.ts` — export form posts and streams; flag-off ⇒ 404/`notFound`/
  unavailable; CE renders unavailable, no throw.
- **Retired-surface guard:** `server/src/test/unit/product/ampRetiredWorkspaceSurface.test.ts`
  — asserts **no portable-format code path remains**: no `portable*` modules resolve, the
  restore route/action/CLI are gone, `restore-portable-workspace.ts` is gone, and the
  retired tables are absent post-migration. A grep/import-probe test, not a source-text-only
  assertion.
- **Demonstration (review):** customer admin exports → downloads `workspace-<id>.amp` →
  `alga-migrate validate|inspect` → import into a fresh tenant → records and files present;
  corrupted attachment rejected; kill switch `FORCE_CAPABILITIES=co-managed:off` ⇒ no export
  and import refused.

## 13. Deliberately NOT done

- No read/convert/migrate of existing L7b1/2/3 portable archives; the old format and
  restore command are deleted, not kept alongside.
- No credential-vault export (excluded, `secret`); no passphrase on the package.
- No non-co-managed AMP connectors beyond the existing CSV/ConnectWise producers.
- No update/merge-by-source-key; import stays create-only + identity-ledger idempotency.
- `products` / `vendor_products` remain import-only (not exported), as in AMP v1.
- No automatic tenant activation or subscription provisioning on import.

## 14. Risks

1. **Co-managed permission scoping.** The export admin gate must be re-derived from the
   session/relationship, not from `withCoManagedExportAdmin`'s old portable path. A wrong
   gate leaks a workspace (records + files) to an unentitled admin. Mitigation:
   `ampExportAuthorization.ts` + a dedicated gate test, plus the flag-off test.
2. **File streams and memory.** Whole-workspace export must not buffer all bytes in memory;
   stream to temp, hash while writing, enforce caps, then stream to the browser and delete
   (24h TTL). Zip-bomb guard runs on expanded bytes, not compressed.
3. **Restore idempotency.** Retry must reuse the same job/target and never duplicate; the
   package-hash ↔ target-UUID binding and the identity ledger are the anchors. Prove with
   the persisted retry test.
4. **Tenant-boundary safety.** A workspace package must only land in a fresh target it
   created; an existing tenant owned by another package is rejected. Cross-tenant IDs and
   native Alga IDs in the package are rejected. Prove with the isolation test.
5. **Extended-entity width.** ~100 entities must map to real Alga domains without dumping
   schema. Consumers without a native domain must report the limitation, not discard
   records. The conformance fixture is the guard against silently narrowing coverage.
6. **Deletion fallout.** `portable*` code is imported from several workers
   (`initializeScheduledJobs`, Temporal `setupSchedules`, `tenant-deletion-activities`).
   Removing the lazy hook must not take down a worker that cannot resolve
   `@alga-psa/co-managed`; keep the dynamic-import guard where a boot-time edge remains.

## 15. Answer to the reviewer question

Yes. A co-managed customer admin (capability `co-managed:serves`, internal user) opens the
export page, which streams an AMP 2.0.0 ZIP (`data.sqlite` + `attachments/<aa>/<sha256>`)
containing records **and** file bytes, with declared exclusions (`msp_private`, `commercial`,
`secret`, `deferred`, `attachment_unreadable`). The package is self-proving via
`content_sha256` + `attachments_sha256`. It validates/inspects with the AMP CLI and restores
into a fresh Alga tenant through the AMP import engine (create-only, idempotent, isolated,
users inactive, connections reauth, dispatch paused), and any other AMP consumer can read
the same neutral entities. One format, one import engine; the portable archive and restore
path no longer exist.
