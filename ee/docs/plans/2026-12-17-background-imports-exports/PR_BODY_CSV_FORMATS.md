## In plain words

**What a user sees.** CSV files that Excel saves in Europe can now be imported. They have semicolons between the columns, decimal
commas, and often an older text encoding that turned "Müller" into "M�ller". AlgaPSA recognizes all three by itself.

- **Import windows** (clients, contacts, tickets, project tasks, opening stock) show how the file was read: text encoding and
  column separator, and the decimal mark where the import has number columns. The user can change each of them. If the file cannot
  be read that way, a message next to the choices says why and the former reading stays. The message goes when a list is opened again.
- **Price books** show the same choices in the step where columns are mapped.
- **Imports in Settings** recognize the format too. The import's page says what was used; it cannot be changed there yet.
- **Tax and Xero files and the asset import** get the encoding only. Tax and Xero files still need commas.

**Clear errors.** A file that cannot be read now says why: it is empty, it has no header row, row 7 has 3 columns instead of 5, a
quotation mark in row 9 is not closed, or the encoding is unknown. When an export has several files, the message names the file.
In Settings, a CSV file without any content is refused before it is uploaded.

**Row numbers match the file.** Notes, errors, the price book preview and its report count the header row and blank lines, as a
spreadsheet does. Imports made before this change keep their old numbers.

**Rows with the wrong number of columns.** In the import windows they no longer stop the file. The window lists them before the
import starts, leaves them out and imports the rest. If no row fits, it says so and does not start. In Settings and price books the
file still stops at the first such row, and the message now names it.

**Values with two meanings are never guessed.**

- `1.234` in a file with decimal commas can be 1.234 or 1234. The value is flagged on its row and not imported.
- Project tasks: a slash date such as 03/04/2026 is flagged in semicolon files. Files with commas or tabs keep month/day.
- Dates with points, such as 24.12.2026, have the day first in every file, also with a time, AM/PM or a time zone after them.
- Price books: a cost or a suggested retail price that cannot be used is listed with its row above the preview and shown on the row.
  The item is still imported, without that amount.
- Project tasks: a number that used to be cut short, such as `1,5` becoming 1, is now flagged in any file.
- Marketplace price lists: a wholesale or retail amount such as `12,50` in a file with decimal points used to become 1250. It is now
  refused and named in the preview. Other amounts in Settings and price books were already refused.
- ConnectWise and MSP Manager: hours follow the file's decimal mark too, so `1,25` is 75 minutes. `1.234` hours in such a file is
  flagged.

**What was not done**

- Four encodings are supported: UTF-8, Windows-1252 and the two forms of UTF-16. Other files must be saved as "CSV UTF-8".
- The format of an import in Settings cannot be changed until the next card.
- Slash dates outside project tasks are read as before.
- No mapping step in Settings, no exports.

**What was checked.** Automated tests, some of them with a real database. In a running app: a Windows-1252 file with semicolons
through the Clients and Contacts windows and through Settings, with correct umlauts in the saved records. The automated browser tests
for the new cases are written but **were not run**. See the end.

**What needs a decision.** Nothing.

## What changed

- **One reader.** `@alga-psa/core/csvFile` decides the encoding from every byte of the file, finds the separator, parses, and names
  what is wrong. `@alga-psa/core/csvValues` reads numbers and dates and reports the ones with two meanings.
- **One set of controls.** `CsvFileFormatControls`, `CsvUnevenRowsNotice` and `useCsvFile` in `packages/ui`, used by the five windows;
  the price book dialog uses the first.
- **Streaming converter.** `streamSpreadsheet` still keeps the file on disk. It reads it once more to find the encoding, because the
  first umlaut can be far down. ConnectWise and MSP Manager files follow their file's decimal mark.
- **Failures.** `SpreadsheetReadError` carries a code and the row. Five new job failure codes (`csv_*`) and five upload codes
  (`AMP_CSV_*`) lead to translated messages. The import's page names the file when an export has several,
  also when the files were uploaded. A file with a header row and nothing below it is an error when it is imported on its own; in an
  export of several files an empty one is normal.
- **Notes on the import's page.** `CSV_FILE_FORMAT` says how the file was read when that was not UTF-8 with commas.
  `CSV_AMBIGUOUS_VALUE` names an amount with two meanings and hides it from users who may not see prices.
- **Refused amounts in price books.** The first price row of an item carries a cost that cannot be used (`__cost_text`,
  `__cost_error`), so the preview and the downloaded report can name it. Marketplace rows carry `suggestedRetailError`.
- **Price book uploads.** The corrected format travels in the `x-amp-csv-format` header. The format is part of the upload's identity when
  the user corrected the encoding or the separator, when the text is not UTF-8, or when decimal commas change an amount in the file. A
  file that was misread before this change therefore starts a new job. Other earlier uploads, such as a semicolon file with prices like
  12.50, still find their job.
- **Translations** for all ten languages and the two pseudo-locales.

## Worth knowing in review

- Opening stock row numbers now count the header row, as in the other windows and in the spreadsheet.
- A price row's `source_record_id` is now its row in the file. Derived ids of other records still count data rows, so that importing a
  file again finds the records it made before. The key of a supplier offer without a usable code or name counts data rows for the same
  reason.
- HaloPSA files are written by our own pull, always as UTF-8 with commas and decimal points. A copy saved again in another format is
  read and noted, but its numbers are still expected with a decimal point.
- A marketplace list with commas between columns and amounts such as `"12,50"` keeps its old upload identity. Uploading that same file
  again into the same price book reopens the earlier report, where it was read as 1250. The same holds for a price book with commas
  or tabs whose cost dates have points, such as 24.12.2026: the earlier report, which refused those dates, opens again.
- Not switched, because they do not go through these readers: the knowledge base and Stripe customer imports and the accounting API.

## Checked

- Unit, dialog and route tests of the touched code, including the real conversion thread.
- Database tests of the import pipeline, price books, marketplace price lists and HaloPSA on a private Postgres. One of them imports a Windows-1252 clients
  file with semicolons, as Settings does, and finds the umlauts in the saved name.
- By hand in a headless browser: the imports named above, and in the Clients window the change to UTF-8, its message, and the way back.
- Type checks of the server (Community and Enterprise) and of the touched packages. The i18n checks.

**Not run**

- The two new cases in `records-import-dialogs.playwright.test.ts`: "files that Excel saves in Europe" for the Clients and Contacts
  windows, and "the same kind of clients file through Settings > Import/Export".
- `price-book-csv-import.playwright.test.ts` and `opening-stock-import-dialog.playwright.test.ts`, where the expected row numbers changed.
