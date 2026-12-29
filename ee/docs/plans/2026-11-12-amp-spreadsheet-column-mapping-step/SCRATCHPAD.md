# Scratchpad — Spreadsheet import: interactive column-mapping step

- Plan slug: `amp-spreadsheet-column-mapping-step`
- Created: `2026-11-12`

## Decisions

- (2026-11-12) Mapping is a producer-side concern: it decides how a spreadsheet becomes an AMP package. It therefore sits before the job exists, not as a new job state. No `migration_job_state` enum change, no stored source file, no orphan cleanup.
- (2026-11-12) Two stateless requests (inspect, then convert with the confirmed mapping). The browser re-sends the file. The alternative (retain the source server-side between steps) adds storage and lifecycle for no user-visible gain at current file sizes.
- (2026-11-12) The inferred mapping stays, demoted from decision to proposal. The alias tables keep their value for common headers; no new language-specific aliases are added.
- (2026-11-12) One target catalogue function in the connector feeds the UI, route validation and the engine's `validateMapping`, so required-field rules cannot drift between them.
- (2026-11-12) Reuse `MappingGrid` from the Configure panel instead of a new grid component.
- (2026-11-12) Use the existing `migration_mapping_profiles` table for remembered mappings. One automatic profile per (entity type, header signature).

## Discoveries / Constraints

- (2026-11-12) `server/src/app/api/migrations/spreadsheet/route.ts` calls `inferSpreadsheetMapping` then `convertSpreadsheets` in one request and throws `AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS` on an empty mapping.
- (2026-11-12) The engine (`packages/migration-connectors/src/csv/engine.ts`) validates a mapping in `validateMapping`: source header must exist, target must be an AMP column of the entity or a contacts special (`full_name`, `client_name`), derived columns are refused.
- (2026-11-12) Required rules live in the engine: `REQUIRED_TEXT_COLUMNS`, `REQUIRED_ANY_OF_COLUMNS` (contacts: first or last name; vendor products: product reference or SKU) and required entries in `AMP_ENTITY_REFERENCES`. A row missing one is skipped with a warning, not failed.
- (2026-11-12) Money columns (`price_minor`, `cost_minor`, `unit_cost_minor`) are reached only through aliases today because a `*_minor` header is ambiguous. In the mapping UI they need labels like "Price" and "Cost", and the cell is still read as a major-unit decimal.
- (2026-11-12) Unmapped columns are preserved (extension data / custom field values) and, for assets, can be mapped to custom asset-type fields in Configure (`customFieldMapping`). The mapping step must not break that: "Do not import" in this step means "not a standard field", and the diagnostic wording should stay accurate.
- (2026-11-12) `MappingGrid` is a private component at the bottom of `MigrationConfigurePanel.tsx` with props `sourceNames`, `targetOptions`, `mapping`, `onChange`, `allowClear`, `detail`.
- (2026-11-12) `listMigrationMappingProfiles` / `saveMigrationMappingProfile` exist in `server/src/lib/migrations/migrationActions.ts`; grep finds no caller outside that file. The save action already avoids `knex.fn.now()` in `ON CONFLICT` for Citus.
- (2026-11-12) The spreadsheet namespace is derived from the source file bytes (`spreadsheetNamespace.ts`), so re-uploading the same file with a different mapping reuses the same identity namespace. Check what that means for a second import of the same file after a corrected mapping: the identity ledger will match the earlier records.
- (2026-11-12) The upload dialog already has a post-stage diagnostics state (`stageDiagnostics`, "Continue to configure"). Keep it after Import.
- (2026-11-12) Open PR #4225 edits `spreadsheet/route.ts` and `MigrationJobsHome.tsx` (content-type lines only). Expect a small merge either way.

## Commands / Runbooks

- Connector tests: `npm test -w @alga-psa/migration-connectors`
- Route tests: `npx vitest run server/src/test/unit/migrations/migrationSpreadsheetRoute.test.ts` from `server/`
- AMP pipeline integration: `server/src/test/integration/ampMigrationPipeline.integration.test.ts`

## Links / References

- Ticket: alga-2026-0002825
- Parent plan: `ee/docs/plans/2026-11-12-amp-spreadsheet-decoding-and-parse-errors`
- Mapping semantics: `docs/reference/amp/mapping.md`, `docs/reference/amp/connectors.md`
- Prior art for a mapping UI in list-page importers: `packages/clients/src/components/clients/ClientsImportDialog.tsx`, `packages/clients/src/components/contacts/ContactsImportDialog.tsx`

## Open Questions

- See PRD. The identity-namespace behavior on re-upload with a corrected mapping needs a decision during implementation: is updating the earlier records the right result, or should the namespace include the mapping?
