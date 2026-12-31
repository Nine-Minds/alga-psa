# PRD — Spreadsheet import: remember column mappings, keep repeated Excel columns

- Slug: `amp-spreadsheet-column-mapping-step`
- Date: `2026-11-12`, rescoped `2026-12-29` by the captain
- Ticket: alga-2026-0002825 (import half)

## Why this plan was reduced

The original plan was written before AMP progressed. PR #5059 (merged 2026-12-26) shipped the column-mapping step: inspect endpoint, editable mapping with samples, required-field checks, server validation and stored job mapping. PRs #5006 and #5114 shipped encoding, delimiter and parse-error handling. This plan covers only what main still lacks. Main's design is the baseline: extend it, do not replace it.

Checked against main at `fba9c141fa`:

- `migration_mapping_profiles`, `listMigrationMappingProfiles` and `saveMigrationMappingProfile` exist, but nothing calls the two functions. A repeat upload starts from the inferred mapping every time.
- `worksheetToSheet` in `packages/migration-connectors/src/csv/parse.ts` writes every column to `record[header]`. When a workbook repeats a header, the last column overwrites the others and their values are lost. `csvHeaders` already makes repeated CSV headers unique (`Name`, `Name_1`).

## Scope

### 1. Reuse a confirmed mapping

- When a user starts an import with a confirmed mapping, save it for the tenant, record type and header signature in the existing table. One automatic profile per combination; a later confirmation replaces it.
- When main's inspect endpoint reads a file with the same signature, it returns the saved mapping as the proposal and says that it came from a saved mapping. Drop saved entries whose header or field no longer exists. If none remain, use the inferred mapping.
- The signature covers the ordered headers, ignoring case and surrounding whitespace. Compute it in one function.
- The mapping step says when the proposal is a saved mapping and offers "Reset to automatic", which restores the inferred mapping.
- Keep tenant scoping and the `import_export:manage` permission. New strings go in every locale file, translated.

### 2. Keep repeated Excel columns

- Make repeated workbook headers unique with the same rule as CSV, so each column can be seen, mapped and kept.
- Check every caller of the shared workbook reader (price books and connectors included) for reliance on the old behavior.

## Keep as main has it

- `POST /api/migrations/jobs/inspect` and `POST /api/migrations/jobs` with `columnMapping`. No new or moved routes.
- The chunked upload with progress, its size limits, and the path for files over 64 MB that skip the mapping step.
- `SpreadsheetColumnMappingStep` from `packages/ui`, and `MappingGrid` inside `MigrationConfigurePanel.tsx`.
- Two columns may share a field. Link fields that cannot match anything stay hidden.
- The shapes of `spreadsheetMappingTargets` and `validateSpreadsheetMapping`.
- `MigrationStager` and the conversion worker, unless a scope item cannot work without a change. Record the reason in the scratchpad.

## Acceptance criteria

- Upload a file, change its mapping, import it, then upload another file with the same headers: the changed mapping is proposed and labelled as saved. Reset restores the automatic one.
- Another tenant, another record type or different headers never receive that mapping.
- An `.xlsx` file with two `Name` columns shows both, and the values of both survive conversion.
- Main's existing import tests pass without weakening their assertions.
