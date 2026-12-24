## In plain words

**What a user sees.** The "Import opening balances" window on the Stock screen no longer holds the screen while it saves. The user
still chooses a file, checks it with Validate and sees a preview. Import then uploads the file, and the window shows how many rows
are done. It can be closed and opened again, and the import can be stopped. At the end every row has a result, with the reason if
it was refused.

**Importing the same file again no longer adds the stock twice.** Until now it added every quantity again, with only a warning.

- A product gets one opening balance per location and batch label. If it is already in, the row is skipped and listed.
- A serial number is imported once, whatever the label.
- To add a second batch of the same products on purpose, give it another batch label.

This also works for files that were imported before this change.

**What else changes**

- A file can hold 100,000 rows instead of 5,000.
- The preview lists the rows that cannot be imported. The user can turn on "Skip invalid rows" to import the others, as for Tickets
  and Project tasks. Before, one bad row blocked the whole file.
- Rows are saved one by one. A stopped import keeps what it already saved, and importing the file again adds only the rest. Before,
  everything was saved at the end or not at all.
- Two lines for the same product and location, without serial numbers, no longer add up. Both are reported as errors that ask for
  the total on one line, and neither is imported. The corrected line can then be imported normally.
- A skipped row whose quantity differs from the one already imported says both quantities, and that a missing quantity goes under
  another batch label.
- A serial number that already exists is skipped instead of blocking the file.
- A user can no longer import stock into another technician's van, or into a location at a client they may not see. The preview no
  longer shows such a location either. The answer is the same as for a location that does not exist.

**What was not done.** No export. No undo for an import. The window was not tried in a real browser: this card had no running app.
The browser test is written but has never been run.

**What needs a decision**

Nothing. Two things to know:

- The plan reported only the second of two lines for one product and location. Refusing both is stricter. It is needed because the
  valid rows can now be imported without the bad ones: with the first line in, the corrected total would have been skipped.
- When a file from before this change has such lines, importing it again lists them as errors and not as already in. No stock is
  added or lost.

This PR is stacked on `feature/project_tasks_csv_import` and shows its changes too until that merges.

## The rule against doubling

1. **One job writes a row once.** The importer writes only through the row's transaction, which also saves the row's outcome. A job
   that is delivered again starts at the first row without an outcome.
2. **One bulk balance per product, location and batch label.** The importer locks the product's inventory settings and the stock
   level. Then it looks for a `receipt` without a unit, for the same product and location, whose `reason` is
   `opening_balance_import: <label>`, ignoring case. If it finds one, the row is `skipped`. The old import wrote the same reason.
3. **One unit per product and serial number**, ignoring case, at any location and with any status. The unique key on
   `stock_units` stays as the last guard.

Another label is an explicit second batch and adds. The preview warns when the location already has stock.

**A correction must not be lost to rule 2.** If one of two lines for a product and location were imported, the corrected total would
be skipped. So the preview refuses all of them. It counts a line with another error too, such as a broken quantity, as long as it
names a known product and location. A line with a mistyped product cannot be matched. If its product is imported from another
line, the corrected total is skipped with a message that gives both quantities.

## What changed

- **No engine change.** Under `packages/jobs/src/lib/migrations` only `recordsImport/recordTypes.ts` changed. The hook, the upload and
  the server actions are used as they are. There is no migration.
- **One generic change to the shared view.** `RecordsImportProgress` has an optional `skippedHint`. It replaces the sentence that tells
  the user to import again with "update existing" turned on, which stock does not have. The other imports do not set it and
  look as before.
- **Importer** in `packages/inventory/src/lib/recordsImport`, record type `opening_stock_balances`, permission `inventory:create`.
  Each row: location, product, settings (created if allowed), the rule, then the movement and the unit or the average cost.
- **One set of lookups** (`openingBalanceReferences.ts`) for the preview and the importer, so they agree. The preview runs as the
  signed-in user, looks names up in groups of 1,000 and returns counts, the first 20 notes of a kind and the numbers of all bad
  rows.
- **Van rule** `isLocationWritableBy`, taken out of `assertLocationWritable`, which now calls it.
- **A product that has settings** is judged by them. Rows with and without serial numbers only refuse each other when the product
  has no settings yet.
- **Average cost** is updated with every row that has a cost, not once per file, with the formula for stock received by hand
  (`averageCostAfterReceipt`, taken out of `receiveStockCore`). As before, quantities without a cost do not affect the average that
  the other rows of the same file give: the dialog sends them last. So the results list them last too, with the row numbers of the
  user's file. Stock from earlier imports counts as stock on hand, also as before. Because the average is rounded at every row, the
  result can differ by a few minor units for a product with many rows.
- **Removed:** `applyOpeningBalance`, `applyOpeningBalanceImport`, their error mapping and texts. A search of the REST API, workflows,
  onboarding, extensions and the AI/MCP registry found no other caller.
- **Unchanged:** no event is published for new units, so search is not told about them. A SKU shared by two products still
  resolves to one of them, now always the same one. Any kind of catalogue item is accepted.
- **Translations** for all ten languages and the two pseudo-locales.

## Checked

- `openingStockRecordsImport` on PostgreSQL and on a single-node Citus 12.1 with the combined migrations: created, skipped and refused
  rows, a restricted user, the same file twice, two users at once, a job delivered again, an interruption in the middle of a row, a
  lost permission. A file that is imported with bad rows left out, corrected and imported again ends with the right totals. A
  second import under the same label, after stock was used up, gives the same average cost as receiving by hand. These two cases ran
  on PostgreSQL only. With the check for repeats taken out, seven of its cases fail.
- 20,000 rows, compared with the file and the database: 19,980 created in 201 seconds, 20 listed by the preview. The same file
  again: 19,980 skipped in 196 seconds. The test delivered the jobs itself. See `TRACKING.md`.
- The engine, actions and project tasks suites on PostgreSQL. `openingBalance.db.test.ts` for the preview. The unit and dialog tests
  of inventory and jobs.
- The i18n checks, the theme, page-chrome and Citus SQL guards, type checks of the server, inventory and jobs, and the Enterprise worker
  build with `verify-migration-build.mjs`.

**Not run:** `opening-stock-import-dialog.playwright.test.ts`, in either edition, including its 20,000-row case.
