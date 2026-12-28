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

## Draft verification on 2026-12-27

- Reviewed F001–F027 against the draft at `317124ab5a`. Inspection validates
  the file before upload. Background preparation owns conversion, skip
  warnings and staging after the chunked upload. The board plan remains the
  snapshot of the original requirements.
- The streaming parser now pauses its input while the consumer drains each
  chunk and keeps a trailing carriage return with its matching line feed.
  Encoding detection stops when a BOM, alternating NULs or invalid UTF-8
  settle the format. An unmarked CSV that appears to be UTF-8 still needs the
  existing bounded validation pass through EOF before parsing. A late
  Windows-1252 byte can change how earlier bytes decode. The buffered
  decoder reads the file once.
- ExcelJS can accept an ordinary ZIP without a workbook part. The parser now
  classifies that as `UNREADABLE_WORKBOOK`. A parsed workbook with no sheets
  still returns `NO_WORKSHEET`.
- Reran T001–T004 and T012 offline. The core decoder and parser suites passed
  86 tests, the Clients and Contacts dialogs passed 31, the shared format
  controls passed 7 and the CLI passed 11. The parser copies matched byte
  for byte. The Windows-1252 contacts fixture includes ä, ö, ü and ß, and
  the connector checks those characters in the AMP output along with the
  encoding notice. An additional `alga-migrate csv` smoke test read both
  Windows-1252 and BOM-marked UTF-16LE fixtures into AMP packages and checked
  the decoded contact and encoding diagnostic in each package. A streaming
  smoke test also checked UTF-16LE and UTF-16BE with and without a BOM.
- The worker regression uses a file larger than the 64 MiB inspection limit
  and verifies the row and column counts returned for a late ragged record.
  The inspection tests exercise temporary file cleanup and failure logging.
  Component and locale tests exercise English and German interpolation,
  job detail redaction, skip reasons and all locale placeholders.
- The final connector run passed 237 tests across 20 files. It included
  the existing one-column, pipe, streaming and fixed-heap tests and the
  new chunk-boundary and invalid-ZIP regressions.
- The broad server run encountered nine existing mapping-label assertions.
  They expect a label for `client_since`, which falls back to the generic
  link label. The mapping labels and their locale keys are outside this
  change. The scoped run passed 267 tests across 12 files with only those
  nine assertions excluded.
- Core, Clients, Jobs and UI builds passed. Core, Clients, Jobs, UI, the
  migration connectors and the migration CLI passed typechecking.
  The full server typecheck passed with `NODE_OPTIONS=--max-old-space-size=16384`.
- The Community Edition production build passed using `npm run build:source`
  with the 16 GB Node heap and an empty `secrets/` mount in a private mount
  namespace. Turbopack reported 19 warnings. The live app remained stopped
  with the reconciliation guard and inactive timer in place.

## Review fixes

- Buffered and streaming decoding reject malformed Unicode once a BOM or
  the UTF-16 heuristic identifies the encoding. The existing localized
  encoding error covers these failures, including an incomplete character
  discovered when flushing the streaming decoder. Unmarked invalid UTF-8
  still falls back to Windows-1252.
- Both CSV parser copies count separators in records with empty cells. AMP
  now recognizes the semicolon delimiter in `;;\n;;\n` and rejects the
  empty header. A quoted separator remains cell content.
- Regression coverage includes the buffered connector, streaming inspection
  and conversion, inspection HTTP response, real worker thread, and both
  list import dialogs.
- The offline rerun passed 92 core tests, 33 Clients and Contacts tests,
  7 shared CSV UI tests, 54 focused connector tests, and 203 server tests.
  The server run excluded the same nine pre-existing mapping-label cases.
- The full connector run passed 240 tests, including the fixed-heap
  regression. The focused connector rerun also covered the two additional
  compatibility cases for pipes and quoted separators. All 27 price-book
  tests and 11 CLI tests passed.
- The core build and the core, connector and full server typechecks passed.
  The two parser copies still match byte for byte. The app server remained
  stopped.
