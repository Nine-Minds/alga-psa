# PRD — Spreadsheet import: interactive column-mapping step

- Slug: `amp-spreadsheet-column-mapping-step`
- Date: `2026-11-12`
- Status: Draft
- Ticket: alga-2026-0002825 (import half)
- Depends on: `2026-11-12-amp-spreadsheet-decoding-and-parse-errors`

## Summary

Uploading a spreadsheet under Settings → Imports & Exports converts it with a column mapping the server infers from fixed English alias tables. The user never sees or changes that mapping. This plan inserts a mapping step between choosing the file and converting it: the server proposes a mapping, the user confirms or edits it against sample values, and the conversion uses the confirmed mapping.

## Problem

- `inferSpreadsheetMapping` (`packages/migration-connectors/src/csv/mapping.ts`) matches normalized headers against per-entity alias tables. Headers in another language, or a vendor's own names, match nothing.
- A sheet where nothing matches is rejected. A sheet where some headers match is converted with the rest silently preserved as extra data; required fields that did not match cause every row to be skipped.
- The conversion engine already takes an explicit mapping (`convertSpreadsheets({ files: [{ mapping }] })`), and the CLI exposes it. Only the web upload path withholds it from the user.
- `migration_mapping_profiles` and its server actions (`listMigrationMappingProfiles`, `saveMigrationMappingProfile`) exist for saved mappings keyed by entity type and header signature. No UI uses them.
- Adding more aliases per language does not scale and cannot cover vendor-specific names. The mapping belongs to the user.

## Goals

- For every spreadsheet entity type, the user can map each source column to a target field, or leave it unmapped, before anything is converted or staged.
- The inferred mapping becomes the starting proposal, so files with recognized headers need one extra click and no edits.
- The user sees which target fields are required and cannot continue until they are satisfied.
- A mapping the user confirmed is reused automatically for the next file with the same headers.

## Non-goals

- Changing what the conversion engine does with a mapping, or the Configure / Preflight / Run stages after staging.
- Value transforms (splitting, concatenating, date-format selection, lookup tables). Full-name splitting and client-name carrying stay the engine's two built-in specials.
- Multi-file uploads with cross-file references. One file, one entity type, as today.
- Re-mapping a job after it has staged. The mapping is part of producing the package; a different mapping means uploading again.
- Replacing the Clients and Contacts list-page importers. That is a follow-on decision.
- Asset custom-field mapping in Configure. It stays where it is; unmapped asset columns continue to flow to it.

## Users and Primary Flows

MSP administrator bringing clients, contacts, tickets, assets or price lists in from a spreadsheet.

1. **Recognized headers.** Chooses a file and entity type, clicks Next. The mapping step shows every column already mapped. Clicks Import. Job stages as today.
2. **Unrecognized headers.** Chooses a contacts file with headers in another language. The mapping step shows the columns with sample values and empty targets. Required fields (Email, and one of First Name / Last Name / Full Name) are flagged. The user picks targets; the flags clear; Import becomes available.
3. **Repeat upload.** Uploads next month's file with the same headers. The mapping step opens pre-filled from the saved mapping.
4. **Parse failure.** The file has a broken row. The specific error from the decoding plan appears at the Next step; no mapping step is shown.

## UX / UI Notes

- The upload dialog (`UploadPackageDialog` in `MigrationJobsHome.tsx`) becomes two steps for `.csv` / `.xlsx`. `.amp` packages keep the single step.
- Step 1 is the current form (file, entity type). Primary button reads "Next" for spreadsheets.
- Step 2 is a mapping grid: source column, up to three sample values, target select. Use the existing `MappingGrid` from `MigrationConfigurePanel.tsx` (move it to its own file under `settings/migrations/`); its `detail` slot carries the sample values. Do not build a second grid.
- Target select options: every mappable field for the entity, with a localized label, plus "Do not import". A target already taken by another column is not offered again.
- Required fields are listed above the grid with a satisfied / missing state. Any-of requirements are shown as one line ("First name, last name or full name").
- When the encoding was assumed (decoding plan), show that line above the grid; the sample values let the user see whether it is right.
- Where the proposal came from a saved mapping, say so, with a "Reset to automatic" action.
- Back returns to step 1 keeping the file. Import runs the conversion; the existing post-stage diagnostics view is unchanged.
- Dialog must be wide enough for three columns; follow the Configure panel's layout conventions.

## Requirements

### Functional Requirements

**Target catalogue (packages/migration-connectors)**

- `spreadsheetMappingTargets(entityType)` returns the mappable targets for an entity: column key, whether it is required, and any-of groups. It is derived from `AMP_TABLE_COLUMNS`, the engine's derived-column and special-target sets, `REQUIRED_TEXT_COLUMNS`, `REQUIRED_ANY_OF_COLUMNS` and `AMP_ENTITY_REFERENCES`, so the UI, the route validation and `validateMapping` share one definition.
- Derived columns (`package_record_id`, `external_identifier_namespace`, `extension_json`) are never targets.
- Contacts include the `full_name` and `client_name` specials. `full_name` satisfies the first/last-name any-of group.
- `validateSpreadsheetMapping(entityType, headers, mapping)` returns structured problems: unknown source header, unknown target, duplicate target, missing required target.

**Inspect endpoint**

- `POST /api/migrations/spreadsheet/inspect` accepts the same streamed upload and headers as the convert route and applies the same guards (permission, size, extension, declared-size match). The shared intake is one helper used by both routes.
- It parses the file and returns: `headers`, `sampleRows` (first five data rows), `rowCount`, `encoding`, `encodingAssumed`, `targets`, `proposedMapping`, `proposalSource` (`saved` or `inferred`) and `sourceSignature`.
- It persists nothing: no file in storage, no job row. The temp directory is removed before the response.
- `proposedMapping` is the newest saved profile for the entity type and source signature, restricted to headers and targets that are still valid; otherwise the result of `inferSpreadsheetMapping`.
- An empty proposal is not an error at this endpoint.
- Parse failures return the specific codes from the decoding plan.

**Convert endpoint**

- `POST /api/migrations/spreadsheet` accepts an optional `x-amp-column-mapping` header: URI-encoded JSON object of source header → target, bounded in size.
- When present, the mapping is validated with `validateSpreadsheetMapping`; a failure returns `AMP_SPREADSHEET_MAPPING_INVALID` with the problems, and nothing is staged.
- When present and valid, it replaces inference. When absent, inference runs as today, including the no-recognized-headers rejection.
- After a successful stage with an explicit mapping, the mapping is saved as the profile for that entity type and source signature (one automatic profile per signature, upserted).

**Source signature**

- One function computes the signature from the header row (normalized, order-preserving) and is used by inspect, convert and the profile lookup.

**Dialog**

- Two-step flow as described under UX, driven by the inspect response.
- The file is sent twice (inspect, then convert); the browser keeps the `File` object between steps.
- Import is disabled while required targets are unsatisfied or any target is duplicated.
- All new strings are i18n keys present in every locale file.

### Non-functional Requirements

- Mapping validation happens on the server; the client checks are a convenience only.
- The inspect endpoint must not materialize the upload in memory beyond what parsing already does.

## Data / API / Integrations

- No schema change. `migration_mapping_profiles` is used as designed: unique on (tenant, entity_type, source_signature, name). The automatic profile uses one fixed name.
- New route `POST /api/migrations/spreadsheet/inspect`.
- New optional request header on `POST /api/migrations/spreadsheet`; new error code `AMP_SPREADSHEET_MAPPING_INVALID` in the closed set.
- CLI and connector config format are unchanged.

## Security / Permissions

- Both routes require `import_export:manage`, as the convert route does today.
- Sample rows are returned only to the uploading user in the same request. Nothing from the file is stored by inspect.
- The mapping header is user input: validate shape, bound its size, and never use a source header or target as an object key without the engine's existing own-property guards.

## Rollout / Migration

- Ships complete; no flag. Files with recognized headers gain one confirmation step.

## Open Questions

- Should sheets where nothing is recognized skip straight to the mapping step (this plan) or keep a warning banner explaining that nothing matched? Default: go to the mapping step with an explanatory line.
- Should saved mappings be user-visible and nameable (the table supports names), or stay one automatic profile per header signature? Default: automatic only.
- Reference columns (`*_package_record_id`) are valid targets in the engine for multi-file CLI conversions. In a single-file upload they resolve only within that file. Default: offer them, labelled as "source ID of …", because hiding them would make the web path weaker than the CLI.
- Sending the file twice doubles upload time for very large sheets. Alternative is retaining the source between steps as a stored artifact with cleanup. Default: send twice; revisit if large files make it a problem.

## Acceptance Criteria (Definition of Done)

- A contacts CSV whose headers match no alias can be imported end to end by mapping its columns in the dialog; the staged records carry the mapped values.
- A CSV with recognized headers shows a fully pre-filled mapping and imports without edits.
- Import is blocked, with the missing field named, until required targets are mapped.
- A second upload with the same headers opens pre-filled from the saved mapping.
- A tampered mapping (unknown target, duplicate target, header not in the file) is rejected by the server with `AMP_SPREADSHEET_MAPPING_INVALID`, and no job row or stored file is created.
- The inspect endpoint leaves no job row and no stored file.
- `.amp` uploads behave exactly as before.
