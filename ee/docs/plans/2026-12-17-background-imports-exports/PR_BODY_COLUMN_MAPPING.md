## In plain words

**What a user sees.** In Settings > Imports & exports, choosing a CSV or Excel file and what its rows are now leads to a new step.
It lists the columns of the file with sample values and the field each column goes to. The user can change every choice. Before, a
file without a known column name was refused, and a column nobody recognized could not be assigned.

- **Required fields.** If one has no column, the step names it and the import cannot start.
- **Columns without a field** are kept as extra fields, as before. The step says so.
- **German column names** such as Firma, Vorname, Straße, Seriennummer or Verkaufspreis are matched automatically, here and in the
  import windows for clients, contacts, tickets and project tasks. English names are matched first.
- **Countries in the clients window** can be written in German or as a code: Deutschland, Österreich, CH. Only English names worked before.
- **Amounts.** The step shows how the first prices and costs will be read, for example `12,50 → €12.50`, and names the ones that
  will be left out and why. 12.50 never becomes 0.125 or 1,250.00.
- **How the file was read** (text encoding, separator, decimal mark) is shown, but cannot be changed.
- **Large files.** Files over 64 MB skip the step. Their columns are matched by name, and a notice says so.

If an import is tried again, it uses the same choices. AlgaPSA packages and imports from ConnectWise, HaloPSA, MSP Manager and
Snipe-IT keep their screens and have no mapping step. One detail differs for them: a warranty, schedule or publication date that is
not a date is now left out with a note. It used to refuse the whole import.

**What was not done**

- The encoding, separator and decimal mark cannot be corrected in Settings.
- German *values* are not translated: "Ja" and "Nein" in a yes/no column are not understood, so a column "Aktiv" is not matched.
  The field labels name the accepted words (yes/no) in every language. If the user chooses such a field by hand, a cell such as
  "Nein" is left out with a note, so a new product with it is saved as active.
  Countries in the clients window are the exception. A column "Aufgabentyp" or "Typ" is not matched either, because tasks store the
  English key of a type. It can be chosen by hand.
- A country the clients window does not know, such as "Bayern" in a column "Land", refuses that row. "Land" is now matched
  automatically, so this can happen without the user choosing the field. Only the result list shows it, not the preview.
- A purchase or warranty date that is not a plain day, such as "unbekannt" or a date with a time of day, is left out with a note.
  Unlike for amounts, the step does not show this in advance.
- The new automated browser tests are written but **were not run**. See the end.

**What needs a decision**

1. **Vorname and Nachname in the contacts window.** That window has one field for the whole name, so a file with the two columns finds
   nothing for it. Such files work in Settings, which has both fields. Is that enough, or should the contacts window join the two?
2. **Locations and Ticket comments** in Settings cannot be imported from a single spreadsheet, and never could: each row must link to a
   client or ticket by its ID inside the same package, and one spreadsheet holds only one type of record. The step now warns about it.
   Either remove the two from the list, or look the client or ticket up by its name or number.
3. **Products without a readable price** are saved with a price of 0, as before. This covers an empty price and an
   amount like `1.299` that can mean two things. When one of the first prices cannot be read, the step now says that a new product
   gets a price of 0. Usage of the product is then billed at 0.
   They could be saved without a price instead. The product list would show "—", but usage of such a product outside a contract line
   would stop the invoice until someone sets a price. Keep 0, or save them without a price? And for spreadsheets only, or for every
   import?

## What changed

- **Mapping rules.** `@alga-psa/migration-connectors/spreadsheetMapping` is a pure module: the fields of each record type, the
  required ones, the money columns, `validateSpreadsheetMapping` and `readMoneyCell`. The proposal, the dialog, the job endpoint and the
  converter all use it, so a proposed field is always one the endpoint accepts. The constants moved there from `engine.ts`. A column
  named like a field the converter fills itself, such as `package_record_id`, used to fail the file. It is now kept as an extra field.
- **German names.** `@alga-psa/core/germanColumnNames` holds one list of meanings. Each import says which field holds a meaning. A
  German name fills only a field that no English name took, and a field goes to one column. "Name" next to "Vorname" is the last name.
  The project tasks window also accepts a part of an English field name, such as "Start" or "Desc". That part must now begin a word:
  the German "Art" (type) used to match inside "start date" and kept "Startdatum" from its field.
- **Countries.** The clients importer looks a `country` cell up by the English name, then the ISO code, then the German name, which comes
  from `Intl.DisplayNames` plus a few common forms such as USA and Großbritannien. Without this, matching "Land" automatically would
  have refused every row of a German file.
- **`POST /api/migrations/jobs/inspect`** (permission `import_export:manage`) returns columns, five sample rows, the proposed mapping, the
  format and the tenant's currency. It stops reading at 64 MB and deletes its temporary file.
- **Storage.** `migration_jobs.column_mapping` is a new nullable `jsonb` column. `POST /api/migrations/jobs` accepts `columnMapping` for
  a single spreadsheet, checks every field and the required ones, and answers `AMP_SPREADSHEET_MAPPING_INVALID` otherwise. Each attempt
  to convert the file reads the mapping from the job. Without one, the column names decide, as before.
- **Dates.** A warranty end such as `31.12.2026` used to refuse the whole file. It is now read like the purchase date. Real Excel
  date cells, typed or computed by a formula, now fill both fields; they used to be left out. A date computed by a formula in any other
  column is now kept as a plain UTC date too, not as text in the server's time zone. `scheduled_at` and `published_at` are read like
  the other timestamps; a value that is not a date is left out with a note instead of refusing the file.
- **Retry of an Excel file.** After a conversion the job carries the name of its package, `people.xlsx.amp`. A later attempt, for example
  after a staging failure, then read the workbook as CSV and failed. It now reads it as Excel.
- **Dialog.** `MigrationSpreadsheetMappingStep` uses the shared `SpreadsheetColumnMappingStep`. All texts are in every language.

Worth knowing for a review:

- Amount readings are computed in the browser with the converter's own parser, not returned by the endpoint. They have to follow
  the currency column when the user changes it.
- Fields that link to another record type are not offered, unless the import requires them or the file has a column of exactly that
  name. A value in such a column refuses the whole package.
- When two columns go to one field, the later column of the file wins, as before. The step points it out.
- An Excel sheet that repeats a header shows it once, because the reader keeps one value for it.

## What was checked

- Tests of the converter, of the four import windows, and of the endpoint, the retry and the dialog in Settings. In the real worker
  thread: a file without known names converts by the chosen mapping and is refused without one, and a file whose names are all known gives
  the same records and notes with the proposed mapping as with none.
  Type checks, translation checks and the migration lint.
- The clients importer on a real PostgreSQL database: rows with Deutschland, Österreich and CH are saved with the right country, and an
  unknown one is still refused.
- All Community migrations ran on an empty PostgreSQL database and created the column. The migration also ran forward and back on a
  distributed Citus table.
- In a running app, by hand in a headless browser, from the file to the saved records: a Windows-1252 CSV of clients, an Excel file of
  contacts with German headers, and a CSV of products with the prices `12,50`, `1.299` and `0,00`, saved as €12.50, €0.00 and €0.00.
  The second is decision 3.

**Not run.** The automated browser tests: `settings-spreadsheet-mapping.playwright.test.ts` (a CSV and an Excel file with German
headers, from the choice of the file to the saved records) and the changed Settings case of `records-import-dialogs.playwright.test.ts`.
