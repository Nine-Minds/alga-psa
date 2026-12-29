# PRD — Spreadsheet import: text decoding, delimiter detection and specific parse errors

- Slug: `amp-spreadsheet-decoding-and-parse-errors`
- Date: `2026-11-12`
- Status: Draft
- Ticket: alga-2026-0002825 (import half)

## Summary

Spreadsheet imports read every CSV as UTF-8 and report almost every failure with one sentence: "The spreadsheet could not be imported. Please try again." This plan adds one shared text-intake function (encoding detection plus delimiter detection) and replaces the catch-all with specific, localized parse errors that name the row and the problem.

## Problem

Three defects share one cause: nothing between "bytes arrived" and "rows exist" is owned by a single layer.

1. **Encoding.** `packages/migration-connectors/src/csv/parse.ts` calls `readFile(path, 'utf8')`. A CSV saved by Excel on a Western-European Windows machine is Windows-1252. It does not fail: every non-ASCII character becomes U+FFFD and is imported that way. A UTF-16 export does fail, with the catch-all message. The Clients and Contacts list-page importers have the same gap (`File.text()` is UTF-8 only).
2. **Delimiter.** The AMP path uses Papa Parse, which detects `;` and tab. The list-page importers use `parseCSV` in `packages/core/src/lib/csvParser.ts`, which splits on `,` only. Excel in locales whose list separator is `;` (most of continental Europe) writes semicolon-delimited CSV even when saving as "CSV UTF-8", so those files arrive as one column.
3. **Errors.** `server/src/app/api/migrations/spreadsheet/route.ts` maps every unclassified throw to `AMP_SPREADSHEET_FAILED`. The parser already knows "row 14 has 6 columns; expected 5" or "quote not closed", but the user sees "please try again", and retrying cannot succeed. When every row is skipped for a missing required column, the user sees "This package contained no importable records" and the conversion diagnostics that explain why are discarded.

The ticket that prompted this reports the catch-all message on a client/contact upload. From source alone the exact cause cannot be determined, which is itself the defect: the product cannot tell the user either.

## Goals

- One function turns uploaded bytes into text with a known encoding, and every CSV importer that this plan touches uses it.
- CSV files in UTF-8 (with or without BOM), UTF-16 (LE/BE) and Windows-1252 import with correct characters.
- `parseCSV` accepts comma, semicolon and tab delimited files.
- A parse failure tells the user what is wrong and where, in their language.
- "No importable records" tells the user why the rows were skipped.

## Non-goals

- Changes to the existing column-mapping step.
- Statistical detection of other single-byte code pages (Windows-1250, -1251, ISO-8859-2 and so on). They cannot be told apart from Windows-1252 without a language model. The fallback is reported to the user so a wrong guess is visible.
- A user-selectable encoding override. Listed under Open Questions.
- Tolerating ragged rows. A row with the wrong column count stays a hard failure; this plan only makes it say which row.
- Moving the ticket, project-task, KB or tax CSV importers onto the decoder. They get delimiter detection for free through `parseCSV`; their byte decoding is left with a `LEVERAGE:` marker.
- Collapsing the two copies of `csvParser.ts`. Both are patched in lock-step, as the existing `LEVERAGE:` marker requires.

## Users and Primary Flows

MSP administrator importing clients, contacts or other records from a spreadsheet exported by another tool.

1. Uploads a CSV under Settings → Imports & Exports. The file is Windows-1252 and semicolon-delimited. It stages with correct umlauts and an info diagnostic saying the encoding was assumed.
2. Uploads a CSV with a broken row. The dialog says: "Row 14 has 6 columns but the header row has 5. Check for a missing or extra separator." Nothing is staged.
3. Uploads a contacts sheet with no usable email values. The job detail says no rows could be imported and lists the first reasons.
4. Imports the same semicolon-delimited, Windows-1252 file through the Clients or Contacts list page. Columns split correctly and characters are intact.

## UX / UI Notes

- No new screens. Error text appears in the existing destructive `Alert` in the upload dialog (`MigrationJobsHome.tsx`).
- Messages interpolate `row`, `expected`, `actual`. Row numbers are file line positions as the user sees them in a spreadsheet (header is row 1).
- For "no importable records", show up to five distinct reasons below the message using the existing diagnostics list markup in the job detail after background preparation.
- The encoding fallback appears as an info conversion diagnostic in the existing "staged with diagnostics" list.

## Requirements

### Functional Requirements

**Decoder (packages/core)**

- `decodeSpreadsheetBytes(bytes: Uint8Array): { text: string; encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1252'; assumed: boolean }`.
- Order: BOM (UTF-8, UTF-16LE, UTF-16BE) → BOM-less UTF-16 heuristic (NUL in alternating positions across the first kilobytes) → strict UTF-8 (`TextDecoder` with `fatal: true`) → Windows-1252.
- `assumed` is true only for the Windows-1252 fallback and the BOM-less UTF-16 heuristic.
- The BOM is stripped from the returned text.
- Runs in Node and the browser (uses `TextDecoder` only).

**Delimiter detection (packages/core and the server copy)**

- `parseCSV` detects the delimiter among `,`, `;` and tab from the first lines, counting only separators outside quotes, choosing the candidate that yields a consistent column count greater than one, preferring `,` on a tie.
- An explicit `delimiter` option bypasses detection.
- A file that parsed correctly before this change parses identically after it.

**AMP CSV parser (packages/migration-connectors)**

- `parseCsv` reads bytes and decodes through `decodeSpreadsheetBytes`.
- `ParsedSheet` carries `encoding` and `encodingAssumed`.
- The conversion emits info diagnostic `CSV_ENCODING_ASSUMED` when `encodingAssumed` is true.
- Parse failures throw `SpreadsheetParseError` with a `code` and structured `params`, not a formatted string: `ROW_WIDTH` (`row`, `expected`, `actual`), `MALFORMED_QUOTES` (`row`), `NO_HEADER`, `UNDETECTABLE_DELIMITER`, `UNREADABLE_WORKBOOK`, `NO_WORKSHEET`.
- XLSX failures from ExcelJS (corrupt archive, password-protected, not a workbook) are wrapped as `UNREADABLE_WORKBOOK`.

**Route and UI**

- `migrationUploadErrors.ts` gains one closed code per parse error. Inspection maps `SpreadsheetParseError` to its code and returns `{ error, params }`. Background preparation preserves the applicable code and integer row or column counts.
- When background conversion finds no importable spreadsheet records, the job detail includes up to five distinct conversion warnings.
- `migrationUi.ts` maps each new code to an i18n key and English default; the dialog passes `params` to `t()`.
- New keys exist in every locale under `server/public/locales/*/msp/settings.json`.
- `AMP_SPREADSHEET_FAILED` remains for genuinely unclassified errors and is still logged with tenant and route.

**List-page importers**

- `ClientsImportDialog.tsx` and `ContactsImportDialog.tsx` decode with `decodeSpreadsheetBytes(new Uint8Array(await file.arrayBuffer()))` instead of `file.text()`.

### Non-functional Requirements

- No raw engine or storage message reaches the browser; the closed-code contract in `migrationUploadErrors.ts` is preserved.
- Decoding adds no second full read of the file.

## Data / API / Integrations

- No schema change.
- `POST /api/migrations/jobs/inspect` returns a closed error code and structured `params` for classified parse failures. The preview uses a temporary file and has a 64 MiB limit.
- The mapping confirmation, chunked upload, and job submission use the existing workflow. Background preparation classifies the same parse failures for uploads that bypass inspection. If all rows are skipped, the job detail lists up to five distinct conversion warnings.
- Both the CLI and the background worker use the connector’s streaming spreadsheet conversion. The buffered connector parser and the list-page importers use the shared byte decoder.

## Security / Permissions

- Unchanged: `import_export:manage` gates the route.
- `params` contains only integers. Diagnostics returned on the no-importable-records path are the same strings already returned on success; they contain header names and cell values from the user's own file, never server paths. The existing parse messages embed the temp file path; the structured error removes that.

## Rollout / Migration

- Ships complete; no flag. Behavior changes only for files that previously failed or imported with corrupted characters.

## Open Questions

- Should the upload dialog offer a manual encoding choice when the fallback was assumed? Default in this plan: no. The mapping step in the stacked plan shows sample values, which makes a wrong guess visible before import.
- Should a BOM-less file that is valid UTF-8 but also plausible Windows-1252 (pure ASCII) report an encoding at all? Default: report `utf-8`, `assumed: false`.

## Acceptance Criteria (Definition of Done)

- A Windows-1252, semicolon-delimited contacts CSV with `ä`, `ö`, `ü`, `ß` stages through Settings → Imports & Exports with those characters intact and a `CSV_ENCODING_ASSUMED` diagnostic.
- The same file imports through the Contacts list page with columns split and characters intact.
- A UTF-16LE CSV with BOM stages correctly.
- A CSV with one short row returns the row-width code with the correct row number, and the dialog renders the localized sentence in English and German.
- A corrupt `.xlsx` returns the unreadable-workbook code.
- A sheet whose rows all lack a required column returns the no-importable-records code together with the reason.
- An unexpected throw still returns `AMP_SPREADSHEET_FAILED` and is logged.
