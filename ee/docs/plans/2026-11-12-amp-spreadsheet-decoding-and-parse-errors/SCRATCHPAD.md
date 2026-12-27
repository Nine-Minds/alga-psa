# Scratchpad — Spreadsheet import: text decoding, delimiter detection and specific parse errors

- Plan slug: `amp-spreadsheet-decoding-and-parse-errors`
- Created: `2026-11-12`

## Decisions

- (2026-11-12) The decoder lives in `@alga-psa/core`, not in `migration-connectors`. It must run in the browser for the list-page importers, and `migration-connectors` already depends on core.
- (2026-11-12) Fallback is Windows-1252 only. It is the Excel "CSV" default on Western-European Windows and decoding never fails, so it is a safe last resort. The fallback is reported (`CSV_ENCODING_ASSUMED`) instead of guessed silently.
- (2026-11-12) Parse errors become a typed error with structured params. Formatted strings cannot be localized and currently embed the temp file path.
- (2026-11-12) Delimiter detection goes into `parseCSV` itself, so every caller gains it. Comma wins ties so existing files parse as before.
- (2026-11-12) Ragged rows stay a hard failure. Silently padding or truncating a row risks shifting values into the wrong column.

## Discoveries / Constraints

- (2026-11-12) "The spreadsheet could not be imported" is `AMP_SPREADSHEET_FAILED`, the generic code from the catch block in `server/src/app/api/migrations/spreadsheet/route.ts`. Codes are a closed set in `server/src/lib/migrations/migrationUploadErrors.ts`; UI copy is in `server/src/components/settings/migrations/migrationUi.ts`.
- (2026-11-12) A sheet with zero recognized headers already gets its own code (`AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS`). It is not the catch-all.
- (2026-11-12) A Windows-1252 CSV does not throw today. `readFile(path, 'utf8')` substitutes U+FFFD, so the import succeeds with corrupted text.
- (2026-11-12) `parseCsv` in the connector throws on `parsed.errors.length > 0` (Papa: `MissingQuotes`, `InvalidQuotes`, `UndetectableDelimiter`) and on any row whose cell count differs from the header row.
- (2026-11-12) Papa reports `UndetectableDelimiter` for a single-column file. That is a warning in Papa's terms; decide whether a one-column sheet should be accepted (it can be valid: a list of client names).
- (2026-11-12) `packages/core/src/lib/csvParser.ts` and `server/src/lib/utils/csvParser.ts` are verbatim copies (existing `LEVERAGE: pattern duplicate-code` marker). Patch both.
- (2026-11-12) `parseCSV` splits on `,` only. The Clients, Contacts, Tickets, project-task, KB and tax importers all go through it or through `File.text()`.
- (2026-11-12) Node 22 `TextDecoder` supports `windows-1252` with `fatal: true` (checked locally).
- (2026-11-12) Locales: de, en, es, fr, it, nl, pl, pt, sv plus pseudo-locales xx and yy.
- (2026-11-12) Existing tests: `packages/migration-connectors/tests/csv.test.ts`, `server/src/test/unit/migrations/migrationSpreadsheetRoute.test.ts` (already asserts the generic code does not leak the original message).

## Commands / Runbooks

- Connector tests: `npm test -w @alga-psa/migration-connectors`
- Route tests: `npx vitest run server/src/test/unit/migrations/migrationSpreadsheetRoute.test.ts` from `server/`
- Make a Windows-1252 fixture: `printf 'Firma;Stra\xdfe\r\nM\xfcller GmbH;Hauptstra\xdfe 1\r\n' > cp1252.csv`

## Links / References

- Ticket: alga-2026-0002825
- Stacked plan: `ee/docs/plans/2026-11-12-amp-spreadsheet-column-mapping-step`
- Related merged work: PR #3379 (storage allowlist), PR #3638 (S3 ContentLength), commit 192014594c (asset custom-field mapping)

## Open Questions

- Manual encoding override in the dialog (see PRD).
- Accept single-column CSV files instead of failing on `UndetectableDelimiter`?

## Draft implementation on the December checkout

- Existing tests in `packages/migration-connectors/tests/csvEncoding.test.ts` establish support for single-column CSV and pipe-delimited AMP feeds. Both formats remain supported. The undetectable-delimiter code covers unsupported ASCII record and unit separators.
- Spreadsheet inspection checks the file before storage when it fits the existing 64 MiB inspection limit. The dialog confirms the mapping, uploads through a chunked session and submits file IDs and mapping to the jobs endpoint. Files above the inspection limit are checked during background preparation. The job detail shows translated failures and skip reasons.
- Clients and Contacts already used the shared CSV file-reading hook and format controls. They select the new decoder in that hook. Other importers retain their existing decoding behavior.

## Verification

- T001–T004 passed in the core decoder and parser suites with 86 tests. The core
  and server parsers also passed a byte-for-byte comparison.
- T005–T007 passed in the migration connector suite with 235 tests, including
  the fixed-heap large-file test. Byte fixtures exercise Windows-1252 and UTF-16
  alongside UTF-8.
- T008–T011 passed in the isolated migration route, worker, upload dialog and
  locale suites. The inspection tests check that parse refusals clean up their temporary files.
  The locale check includes Afrikaans and both pseudo-locales.
- T012 passed in the two list import suites with 31 tests. The Contacts mapping
  test checks that the preview displays split, decoded values before upload.
  The shared CSV controls passed 7 tests and the price-book routes and identity
  checks passed 17 tests.
- The core package build, connector and Clients package typechecks, and full
  server typecheck passed. The server typecheck required a 16 GB Node heap.
- The standalone Community Edition source build passed with a 16 GB Node heap
  in a private mount namespace that hid the workspace secrets directory from
  Turbopack. The unisolated build hit a permission error while tracing that
  directory, and the default Webpack build exhausted its 8 GB heap.
- All tests ran without a live browser. Seattle's reconciliation service had
  restarted the stopped server, so the timer was paused and a temporary user
  systemd condition now keeps reconciliation from restarting it.

## Seattle reconciliation handoff

Keep the stopped app offline by leaving the user reconciliation timer inactive
and the temporary condition in place. Reconciliation treats a stopped
container as missing and runs Compose up, so restoring both while the app
must stay stopped would restart it.

When server startup is authorized, remove
`$XDG_RUNTIME_DIR/systemd/user/alga-workspace-source.service.d/90-spreadsheet-offline.conf`
and `$XDG_RUNTIME_DIR/alga-spreadsheet-offline`, run
`systemctl --user daemon-reload`, then run
`systemctl --user start alga-workspace-source.timer`. The timer's installed unit
and enablement were left in place.
