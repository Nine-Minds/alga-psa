## In plain words

**What a user sees.** Importing tickets from a CSV no longer holds the screen. The user still picks the board, maps the columns,
checks the preview and decides about names that match nothing. Import then uploads the file, and the dialog shows how many rows
are done. It can be closed and opened again, and the import can be stopped. At the end every row has a result, with the reason if
it was refused.

**What else changes**

- A file can hold 100,000 rows instead of 5,000.
- Rows are saved one by one. A stopped or failed import keeps the tickets it already created. Before, everything was saved in one go at the end.
- "Create new" is offered only for what the user may create: statuses and categories need the right to change ticket settings,
  priorities, clients and contacts the right to create them. Before, everyone could choose it, and the whole import was then
  refused. If the right is missing during the import, only the rows that need it are refused.
- A new status, priority, category, client or contact is created just before the first ticket that uses it. One file can create at
  most 200 new statuses, 200 priorities and 200 categories.
- Importing the same file twice still creates the tickets twice. The dialog now asks first when the file has the same name and
  the same number of tickets as the user's last import.
- A row for a client or contact the user may not see is refused, with the same answer as one that does not exist.
- A client name that belongs to a merged client puts the ticket under the client it was merged into, and the row says so. A
  client name that belongs to an inactive client is refused with its own reason. Before, both rows were refused with a
  duplicate-name error. A contact name that matches only an inactive contact gets a new contact, as before.
- On a board with the standard ITIL categories, a category that matches nothing defaults to "Skip" in the dialog, as it already
  did for ITIL priorities.
- A ticket whose tags the user may not add is refused as a whole.
- Rows of a client the user chose to skip, and invalid rows, are counted in the dialog before the import and are not in the
  results list.
- The results list shows ticket numbers row by row. The old summary with the first 20 ticket numbers is gone.

**What was not done.** Project tasks and opening stock balances: they come next. No exports. No undo for an import. The preview
still offers every client and contact in the account for matching, also to a user who may see only some of them, as before; the
import refuses such rows.

**What was checked.** 20,000 rows went from a CSV to a database, and the results matched the file: 19,980 sent, 19,960 created,
20 refused. **The dialog has not been driven in a real browser yet, in either edition.** A browser test is written but has not
been run.

**What needs a decision.** Nothing new. The four questions of the plan were built as recommended: create on first use, ask before a
repeated file, 100,000 rows, and skipped rows left out of the results.

This PR is stacked on `feature/client_contact_import_dialogs` and shows its changes too until that merges.

## What changed

- **Importer** in `packages/tickets/src/lib/recordsImport`. One row per transaction: client, access check, team, status, priority,
  category, contact, ticket, close-rule audit, tags. Board field rules are applied by `TicketModel.createTicket` with
  `boardFieldPolicy: 'refuse'`, and its refusal, with key and names, becomes the row's message.
- **New names.** `findOrCreateNamed` looks a name up for every row and creates it once, under an advisory lock and in the row's
  transaction. It keeps no ids in memory, so a rolled-back row cannot leave a stale one. A name the user did not confirm is refused.
- **Clients by name or id** follow `merged_into_client_id` to the surviving client (warning `clientMerged`) and refuse an inactive
  one (`clientInactive`). Scope is checked on the client named and on the survivor. `getTicketImportReferenceData` now returns the
  board's `category_type`, which the dialog's default for unmatched categories read and never got.
- **Dialog.** It uses `useRecordsImport`, `RecordsImportProgress` and `RecordsImportFooter` as they are. A row that would exceed the
  engine's size limit is marked invalid in the preview, because one such row refuses the whole file.
- **Route wrapper.** `TicketImportDialogRouteClient` closed the dialog when the import completed. The shared hook also reports an
  import that ended earlier, so the dialog would have closed as it opened. It now only refreshes the list.
- **Removed.** `importTickets` and its message helpers. A search of the whole repository, including the REST API, workflows,
  onboarding, extensions and the tool registry, found no caller outside the dialog and its tests. `queueCreatedEvent` of
  `createContactAs` is gone too: the old import was its only user.
- **Translations** for all ten languages and the two pseudo-locales. A test checks that every row message exists in each, with the
  same placeholders.

**Engine changes: none.** Under `packages/jobs/src/lib/migrations` only `recordsImport/recordTypes.ts` changed.

## Tests that moved or went

| Case | Now in |
|---|---|
| Closed row, chosen closed status, historical dates, explicit teams | `ticketImportHistorical`, through the engine |
| Closed row with one date or none; open row without a date (`contactCacheRollback`) | `ticketImportHistorical`: "fills the dates a row lacks..." |
| Leadless team; no closed status on the board | `ticketsRecordsImport`: "refuses each bad row for its own reason..." |
| Failed row leaves no contact, and the next row creates it (`contactCacheRollback`) | `ticketsRecordsImport`: "leaves nothing behind..." |
| Name-only contact, its event, and the limited user | `ticketImportContactNameOnly`, through the engine, with real roles |
| ITIL priority and category rules (T098, T138, T139) | `itilCategoryBoardRules`, `itilCreateWriters`, through the row importer |
| One permission for each kind of new record (`permissions`) | `ticketsRecordsImport`: "refuses rows that need something created..." |
| No `ticket:create` | `ticketsRecordsImport`: "stops when the user loses the right..."; the start is checked by the engine's own suite |
| Row messages in every language (`boardFields`) | `ticketImportMessages.test.ts` |
| Reference data needs `ticket:read` | Stayed in `ticketImport.permissions.test.ts`, with the new `canCreate` flags |

One case is gone: rows of one file that go to different boards. The dialog never sent such rows, and the board is now one choice
for the whole file.

## Checked

- `ticketsRecordsImport`, `ticketImportHistorical`, `ticketImportContactNameOnly`, `itilCreateWriters`, `itilCategoryBoardRules` and
  the Clients, Contacts, scope, actions, engine and Community suites on PostgreSQL. `ticketsRecordsImport` also on a
  single-node Citus 12.1 with the combined migrations.
- Dialog and unit tests, the board field guard, the i18n checks, type checks of the server and the tickets package.
- The Enterprise worker build with `verify-migration-build.mjs`.
- 20,000 rows: see `TRACKING.md`. The test delivered the jobs itself, without pg-boss or Temporal.

**Not run:** the dialog in a browser and `tickets-import-dialog.playwright.test.ts`.
