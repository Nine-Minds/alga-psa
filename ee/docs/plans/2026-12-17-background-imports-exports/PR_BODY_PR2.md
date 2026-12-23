## In plain words

**What a user sees.** Importing Clients or Contacts from a CSV no longer holds the screen. After the preview, Start uploads the
file and returns. The dialog then shows how many rows are done and how many were created, updated, skipped or failed. The user
can close it or leave the page; the import goes on. Opening the dialog again shows the running import, or the last one with the
result of every row and the reason. An import can be stopped while it runs. "Import another file" puts a finished one away.

**What else changes**

- Two client names that differ only in capitals are now the same client. A file that used to create "ACME" next to "Acme"
  now skips or updates "Acme".
- A client row that fills a billing column (payment terms, billing cycle, credit limit, auto invoice and the like) now needs the
  permission to change client billing. Without it the whole row is refused, not only the billing part.
- A row with tags the user may not add is now refused. Before, the record was imported and the tags were silently left out.
- Updating clients from a file without the columns for inactive, tax exempt or auto invoice now leaves those settings alone.
  Before, such a file set all three to "no".
- A contact row that ends before the column for extra email addresses now keeps the stored ones. Before, an update removed them.
  A blank cell still clears them. Rows that end early keep their other stored values too, as before, except an address (see
  "What was not done").
- A row about a client or contact the user may not see is refused. The answer is the same when that record does not exist.
- A file can hold at most 100,000 rows.
- An ordinary migration may now run for 4 hours instead of 1 before it is cut off. That came with the engine in PR 1 and
  applies to every migration, not only to these imports.

**What was not done.** No exports. No other record types: tickets, project tasks and opening stock balances come next and reuse
this screen. While an import runs the screen shows the counts; the rows are listed when it has ended. An import that ends while
the dialog is closed does not refresh the list behind it; reopening the dialog or the page does. As before, updating a client
from a row with any contact or address value rewrites its whole default address, so address columns that the file or the row
lacks are emptied.

**What was checked.** Both dialogs were driven in a real browser, in Community and in Enterprise: bad rows, update on and off,
closing and coming back, stopping, and a user without the right to update. A file of 20,000 clients went through the dialog in
each edition. It took about four minutes, and the results matched the file: 19,960 created, 20 already there, 20 refused. The
database change was not tried on a Citus database.

**What needs a decision**

1. A finished import stays in the dialog until the user clicks "Import another file"; closing the window does not put it away.
2. A contact that is updated from a CSV becomes active again, because the Contacts dialog sends "active" with every row. It did
   so before this change too. Should an update leave an inactive contact inactive?
3. An import that storage or the host interrupts while the file is read is tried again for up to 24 hours. Until then the user
   sees "Reading the file..." and can stop it.

This PR is stacked on `feature/csv_imports_background_jobs` (PR 1) and shows its changes too until PR 1 merges.

## What changed

- **Upload.** A third purpose for resumable uploads, `records-import`: internal users, `.csv` only, `create` on the records. The
  stored file is marked, and only a marked file of the same user can be imported. Two migrations widen and validate the check
  on `document_upload_sessions.purpose`. Files whose import never started are swept after a day.
- **Server actions** (`recordsImportActions.ts`) start, follow, list, cancel and dismiss an import. They only call the engine's
  service. None of them asks for `import_export`. The check in `createRecordsImport` is the one that counts.
- **Shared screen parts** in `packages/ui`: `RecordsImportContext`, `useRecordsImport` and `RecordsImportProgress`. They know no
  record type; their test uses one that no production file mentions.
- **Dialogs.** Both keep their mapping and preview. `importClientsFromCSV`, `importContactsFromCSV` and `findClientsByNames` are
  removed. A search of the whole repository, including the REST API, workflows, onboarding, extensions and the tool registry,
  found no caller outside the two dialogs and their tests.
- **Browser test.** `records-import-dialogs.playwright.test.ts` drives both dialogs. It is not part of CI. The measurements are in
  `TRACKING.md`.
- **Translations** for all ten languages and the two pseudo-locales. Every reason a Clients or Contacts row can fail with has a
  key, so the results table is in the reader's language, the website, email and length checks included. A page of results loads
  each translation file once, not once per row.

## Engine changes

Found in a review of PR 1, or while fixing those findings, and confirmed in the code. The new tests for the first five fail on
the engine as it was. For the column checks, the two sweeps have a test; the migrations list and the download do not.

| Finding | Change |
|---|---|
| A given-up import could be staged and applied by a late `migration_prepare` | A records import that has ended is never claimed again |
| The same import could also come back through a slow preparation: a dispatch that found it failed set it to `ready` | Preparation stops when the import is no longer its own, and the reset leaves an ended import alone |
| `cleanupMigrationSources` deleted the uploaded CSV minutes after staging | It leaves records imports to `purgeRecordsImports`, so the documented 7 days hold |
| `finish()` wrote counts before it checked that the import was still its own | State and counts are written in one transaction that checks first |
| A storage error during preparation ended the import, which the first fix would have made final | The import goes back to waiting and is tried again |
| Sweeps, the migrations list and the source download named `records_import` before its migration had run | They look for the column first, as for `failure_code`. The download reads the whole row |
| The import file wrote a missing cell like a blank one, so an update from a row that ends early would have cleared website, notes, client since and phone numbers | A missing cell is written without quotes and read as absent. Tested in the file format, in both dialogs and on a database |
| `contactActions.tsx` had its own copy of the phone-row rules | It uses `contactPhoneRows.ts` |

Two small moves: the types a screen needs went from `shared` to `@alga-psa/types`, and the file marker from the service to
`shared/lib/recordsImport/types.ts`. Both are still exported from where they were.

## Tests that moved or went

`clientActions.importCsv.test.ts` and `contactCsvImport.contract.test.ts` tested the removed actions against fakes. Cases the
engine suites lacked were ported to a real database. The others are listed with the suite that covers them.

| Case | Now in |
|---|---|
| National number read in the row's country; tenant's own country and the US fallback; first location added on update; client type case on update; client-since overwritten, unmapped left alone; custom and archived payment terms, stored term kept | Ported to `clientsRecordsImport` |
| Custom email labels; primary address swapped for one the contact has | Ported to `contactsRecordsImport` |
| Website, location and defaults on create; packed extension; tenant currency; no location without data | `clientsRecordsImport`: "creates a client with the defaults...", "creates no location..." |
| Scientific notation, unknown country, bad date, bad type, missing name; failures stay with their row | `clientsRecordsImport`: "fails each bad row by itself..." |
| Update from a template row; default location updated in place; mapped blank date cleared; only missing tags added | `clientsRecordsImport`: "on update clears mapped blank cells..." |
| Existing client skipped and unchanged | `clientsRecordsImport`: "skips an existing name..." |
| No `create`, no `update` | `recordsImportActions`: "refuses to start without create..." |
| Contact phone and packed extension, scientific notation, missing plus sign | `contactsRecordsImport`: "gives each invalid row its reason" |
| Work arrangement cleared or left alone | `contactsRecordsImport`: "on update keeps role and notes..." |
| Row whose client the create gate refuses | `recordsImportScope` and `contactCreateCommand` |

`contactCsvPhoneImportExport`, `contactLocationsCsv` and `contactCreateCommand` now import through the engine. The
`findClientsByNames` cases became cases of `checkExistingClients`, which ignores capitals.
