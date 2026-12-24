## In plain words

**What a user sees.** CSV files that Excel saves in Europe can now be imported. They have semicolons between the columns, decimal
commas, and often an older text encoding that turned "Müller" into "M�ller". AlgaPSA recognizes all three by itself.

- **Import windows** (clients, contacts, tickets, project tasks, opening stock) show how the file was read: text encoding and
  column separator, and the decimal mark where the import has number columns. The user can change each of them.
- **Price books** show the same choices in the step where columns are mapped.
- **Imports in Settings** recognize the format too. The import's page says what was used; it cannot be changed there yet.
- **Tax and Xero files and the asset import** get the encoding only. Tax and Xero files still need commas.

**Clear errors.** A file that cannot be read now says why: it is empty, it has no header row, row 7 has 3 columns instead of 5, a
quotation mark in row 9 is not closed, or the encoding is unknown.

**Rows with the wrong number of columns.** In the import windows they no longer stop the file. The window lists them before the
import starts, leaves them out and imports the rest. If no row fits, it says so and does not start. In Settings and price books the
file still stops at the first such row, and the message now names it.

**Values with two meanings are never guessed.**

- `1.234` in a file with decimal commas can be 1.234 or 1234. The value is flagged on its row and not imported.
- Project tasks: a slash date such as 03/04/2026 is flagged in semicolon files. Files with commas or tabs keep month/day.
- Dates with points, such as 24.12.2026, have the day first in every file.
- Project tasks: a number that used to be cut short, such as `1,5` becoming 1, is now flagged in any file.
- Settings and price books: `12,50` in a file with decimal points used to become 1250. It is now refused.

**What was not done**

- Four encodings are supported: UTF-8, Windows-1252 and the two forms of UTF-16. Other files must be saved as "CSV UTF-8".
- The format of an import in Settings cannot be changed until the next card.
- Slash dates outside project tasks are read as before.
- No mapping step in Settings, no exports.

**What was checked.** Automated tests only. The browser test for the new case is written but **was not run**: this work had no
running app. See the end.

**What needs a decision.** Nothing.

This PR is stacked on `feature/opening_stock_records_import` and shows its changes too until that merges.

## What changed

- **One reader.** `@alga-psa/core/csvFile` decides the encoding from every byte of the file, finds the separator, parses, and names
  what is wrong. `@alga-psa/core/csvValues` reads numbers and dates and reports the ones with two meanings.
- **One set of controls.** `CsvFileFormatControls`, `CsvUnevenRowsNotice` and `useCsvFile` in `packages/ui`, used by the five windows;
  the price book dialog uses the first.
- **Streaming converter.** `streamSpreadsheet` still keeps the file on disk. It reads it once more to find the encoding, because the
  first umlaut can be far down. ConnectWise and MSP Manager files follow their file's decimal mark.
- **Failures.** `SpreadsheetReadError` carries a code and the row. Five new job failure codes (`csv_*`) and five upload codes
  (`AMP_CSV_*`) lead to translated messages. The import's page names the file when an export has several.
- **Notes on the import's page.** `CSV_FILE_FORMAT` says how the file was read when that was not UTF-8 with commas.
  `CSV_AMBIGUOUS_VALUE` names an amount with two meanings and hides it from users who may not see prices.
- **Price book uploads.** The corrected format travels in the `x-amp-csv-format` header. It is part of the upload's identity only when
  something was corrected, so that earlier uploads can still be resumed.
- **Translations** for all ten languages and the two pseudo-locales.

## Worth knowing in review

- Opening stock row numbers now count the header row, as in the other windows and in the spreadsheet.
- HaloPSA files are written by our own pull, always as UTF-8 with commas and decimal points. A copy saved again in another format is
  read and noted, but its numbers are still expected with a decimal point.
- Not switched, because they do not go through these readers: the knowledge base and Stripe customer imports and the accounting API.

## Checked

- Unit, dialog and route tests of the touched code, including the real conversion thread. Type checks of the server and of the core,
  ui, clients, tickets, projects, inventory, jobs, integrations and migration-connectors packages. The i18n checks.

**Not run**

- `records-import-dialogs.playwright.test.ts`, "files that Excel saves in Europe". It covers Clients and Contacts; Settings has no
  browser case.
- Tests that need a database, including a whole price book upload.
