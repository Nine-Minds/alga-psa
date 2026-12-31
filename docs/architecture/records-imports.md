# Records imports

A records import is a CSV import that a user starts from the screen of the records themselves: Clients, Contacts,
Tickets, a project or Stock. It runs as a job of the migration engine: the same tables, job names, runners and ledger as an import on the
Migrations screen. Only these points differ from an ordinary migration:

| | Ordinary migration | Records import |
|---|---|---|
| Marked by | – | `migration_jobs.records_import`, set once by the server |
| Who may use it | `import_export` permission | The person who started it, with the record type's `importAction` (`create` unless it says otherwise) on the records, and `update` too when existing records are updated |
| Steps | Waits for a person at preflight and apply | Prepares and applies without stopping |
| Matching | Planned in preflight | When each row is written |
| Existing records | Fills empty fields | Skipped, or updated with the mapped columns |
| Access | Checked when the apply starts | Checked again for every row |
| Shown in | Migrations screen | The screen it was started from, and nowhere else |

## What happens to a file

1. The screen maps and previews the user's file. It then writes a clean CSV with the record type's field names as headers
   (`serializeRecordsImportFile`) and uploads it with the purpose `records-import`. A cell that the user's row does not
   have is written without quotes and reaches the row importer as an absent field, which an update leaves alone. A blank
   cell is written as `""` and arrives as an empty text. So a dialog passes a missing cell on as `undefined`, never as `''`.
2. `createRecordsImport` checks the permission, stores the profile on a new job and queues `migration_prepare`. It returns
   at once.
3. `migration_prepare` streams the file into `migration_staged_records`. It needs no conversion slot, so a large source
   conversion on the same host does not hold it up. Then it queues `migration_apply`.
4. `migration_apply` writes the rows in batches of 25. Each row has its own transaction, which also saves the row's outcome
   and identity mapping.
5. The screen reads progress and results through `recordsImport/service.ts`.

In Enterprise both jobs run in the Temporal worker. In Community they run under pg-boss in the web process, with a turn for
the event loop after every batch. A process applies one records import at a time and hands the next one back for a minute.

There is no AMP package in between. A package drops rows that lack a required field and splits full names, while these
screens promise an answer for every row exactly as it was typed.

## The screen's side

| Part | Where | What it does |
|---|---|---|
| Upload purpose `records-import` | `packages/documents/src/lib/documentUploadSessions.ts`, `server/src/lib/api/documentUploads/handlers.ts` | Internal users only, `.csv` only. The route asks for the record type's `importAction`. The stored file is marked, and only a marked file of the same user can be imported |
| Server actions | `server/src/lib/recordsImport/recordsImportActions.ts` | Start, status, latest, results, cancel and dismiss, for every record type. They call `recordsImport/service.ts` and translate its messages. A message without a `key` reaches every reader in English, so a row importer gives each one a key |
| `RecordsImportClientProvider` | `packages/ui/src/context/RecordsImportContext.tsx`, mounted by `MspLayoutClient` | Hands those actions to dialogs in packages that cannot import the server |
| `useRecordsImport` | `packages/ui/src/components/recordsImport/useRecordsImport.ts` | Uploads, starts, asks for progress every two seconds while the dialog is open, and finds the user's last import when it opens |
| `RecordsImportProgress`, `RecordsImportFooter`, `PreviousRecordsImportButton` | `packages/ui/src/components/recordsImport/RecordsImportProgress.tsx` | Progress with live counts, the summary, the result of every row, stop and dismiss |

The check when the import is created is the one that counts. The check before the upload only saves a user who may not import
the wait. A file whose import was refused or never started is deleted after a day by `cleanupOrphanedMigrationUploads`.

Closing the dialog does not stop the import and does not dismiss it. Opening the dialog shows a running import, or an ended
one until the user chooses "Import another file". After that it is offered as the previous import. Rows are listed once the
import has ended; while it runs, the screen shows the counts.

## Interruption and recovery

- A row has one outcome for good. The ledger's unique key on staged record and attempt guarantees it. Any later delivery
  starts at the first row without an outcome.
- The apply holds the engine's advisory lock on one database session and writes only through that session. A worker that
  loses the session can no longer write.
- `recoverRecordsImports` queues an import again when it shows no sign of life. It runs every five minutes and whenever the
  user opens the import. It gives up after 24 hours.
- An import that has ended stays ended. A late `migration_prepare` or `migration_apply` finds nothing to do, also for an
  import that was given up before it was ever queued.
- A worker writes the job's state and its counts in one transaction that first checks that the import is still its own. A
  worker that was replaced changes neither.
- A preparation that fails because of the host or the storage goes back to waiting. Only a file that cannot be imported ends
  the import.
- Events are sent after a row commits. If a worker dies between the commit and the event, that event is lost. It is never
  sent twice.

## Retention

Rows, messages and the uploaded file are deleted 7 days after the import ends, by `purgeRecordsImports`. The sweep that
deletes the source files of ordinary migrations as soon as they are staged leaves records imports alone. The job, its counts and its identity mappings
are deleted after 90 days.

## Adding a record type

The engine, the job table and the service know no record type by name. A type is one `RecordsImportDefinition`:

| Part | Meaning |
|---|---|
| `recordType`, `resource`, `targetEntityType` | Its name, its permission resource and its table |
| `importAction` | Optional: `update` when importing changes a record that exists, such as a project that gets tasks. Default `create` |
| `fields` | The columns of the import file |
| `parseOptions` | Optional: choices that apply to the whole file |
| `createImporter` | The write code. It matches the row, checks access and writes |
| `describeRecords` | Names for the results list, limited to what the user may see now |

`server/src/test/integration/recordsImport/recordsImportEngine.integration.test.ts` registers a type that no production
file mentions and runs it through both modes.

### Worked example: tickets

The tickets import resolves clients, contacts, statuses, priorities and categories on screen. Its file therefore carries the
ids of existing records, and names only for what is to be created. These are its files:

| File | Contents |
|---|---|
| `packages/tickets/src/lib/recordsImport/fields.ts` | The columns, and the parser of the choices for the whole file |
| `packages/tickets/src/lib/recordsImport/ticketImportFile.ts` | The rows the dialog resolved, turned into the rows of the file |
| `packages/tickets/src/lib/recordsImport/ticketRowImporter.ts` | Writes one row |
| `packages/tickets/src/lib/recordsImport/ticketImportReferences.ts` | Finds or creates what a row names |
| `packages/tickets/src/lib/recordsImport/ticketImportMessages.ts` | The message for each error, with its key |
| `packages/tickets/src/lib/recordsImport/ticketRecordsImport.ts` | The definition below |
| `packages/tickets/package.json` | An export for `./lib/recordsImport/*` |
| `packages/jobs/src/lib/migrations/recordsImport/recordTypes.ts` | One import and one list entry |
| `packages/tickets/src/components/TicketImportDialog.tsx` | Starts the import and shows its progress |
| `server/public/locales/*/features/tickets.json` | The row messages the importer stores |
| `server/src/test/integration/recordsImport/ticketsRecordsImport.integration.test.ts` | Listed in `scripts/lib/citus-runtime-inventory.mjs` |

```ts
export const ticketRecordsImport: RecordsImportDefinition = {
  recordType: 'tickets',
  resource: 'ticket',
  targetEntityType: 'tickets',
  fields: TICKET_RECORDS_IMPORT_FIELDS,
  parseOptions: parseTicketImportOptions, // the board, and the names to create
  createImporter: async (_knex, _tenant, options) => createTicketRowImporter(parseTicketImportOptions(options)),
  describeRecords: describeVisibleTickets,
};
```

In the dialog, these replace a write inside the request:

```tsx
const run = useRecordsImport('tickets', { isOpen, onFinished: onImportComplete });

// On Start: the cleaned rows, numbered as in the user's file, and the choices for the whole file.
const started = await run.start(
  serializeRecordsImportFile(TICKET_RECORDS_IMPORT_FIELDS, rows, rowNumbers), file.name, 'skip', { boardId, create },
);
// Back to the dialog's first step, which "Import another file" shows again. A refused start stays on the preview.
if (started) resetSteps();

// The file input waits until the last import was looked up.
<Input type="file" disabled={!run.ready} onChange={handleFileUpload} />

// Instead of the dialog's own steps, for as long as `run.shown` is true. The footer works the same way.
<RecordsImportProgress idPrefix="tickets" run={run} name={{ label: t('fields.title'), field: 'title' }} />
```

`name` and `detail` give the two record columns of the results their label, and the field of the file to show for a row that
was not saved. The upload, the actions and the view need no change. `onFinished` is also called when the dialog opens on an
import that has already ended, so it may refresh the list but must not close the dialog.

Three things about tickets that another type may share:

- **Records that rows have in common.** A row may name a status, priority or category that does not exist yet. The names the
  user confirmed are in the options, at most 200 of each. The first row that needs one creates it, inside its own transaction
  and under an advisory lock, after a check of the user's permission at that moment. Later rows, and later files, find it by
  name. So a stopped import leaves nothing unused behind, and a failed row leaves nothing at all. Names are looked up for every
  row: an id kept in memory could be one that was rolled back.
- **No natural key.** Every row creates a ticket, also when the same file is imported again. The dialog asks for a
  confirmation when the file has the name and the number of tickets of the user's last import. The engine itself never repeats a
  row of one import.
- **Rows the user leaves out.** Rows of a skipped client and invalid rows are not sent. The shared summary calls skipped rows
  "already existed", which would be wrong for them.

### Second example: project tasks

The files have the same names, in `packages/projects/src/lib/recordsImport`, and the dialog is
`packages/projects/src/components/PhaseTaskImportDialog.tsx`. What differs from tickets:

- **The parent record is an option.** Every task of a file goes to one project, so `projectId` is in the options and not in a
  column. `parseOptions` checks only its form. The row importer checks the project for every row, before it writes anything: a
  missing project, a missing permission and a project outside the user's access all end in `refuseRow()`.
- **`importAction: 'update'`.** Adding tasks takes the right to change the project, as it does on the project's screen. The
  start of the import, the check before every batch and the upload route all read it.
- **One import per person and record type.** A user cannot import into two projects at once. When the import that
  `useRecordsImport` finds belongs to another project, the dialog says so and links to that project. If that import has
  ended, the dialog dismisses it, and it stays available as the previous import.
- **An option that decides what a row publishes.** `PROJECT_TASK_CREATED` is always published after the row commits.
  `PROJECT_TASK_ASSIGNED` is published only with `notifyAssignees`, because it sends an email and a notification for each task and
  starts workflows and webhooks. The default is one constant that the dialog and the options parser share.
- **Shared parsing.** `projectTaskImportRows.ts` has no server imports. The preview and the importer read dates and hours with
  the same functions, and the file carries them as they were typed.
- **Phases and statuses** are created like the statuses of a tickets import: confirmed in the dialog, capped, and written by the
  first row that needs them. A status is looked up among the columns of its phase, which are the phase's own if it has any.

The import writes tasks with `ProjectTaskModel`, so that model has to load in the Temporal worker. The functions it needs from
the project model are in `packages/projects/src/models/projectStructure.ts`, which imports no server action.
`verify-migration-build.mjs` fails the worker build if that changes.

### Third example: opening stock balances

The files are in `packages/inventory/src/lib/recordsImport`, and the dialog is
`packages/inventory/src/components/ImportOpeningBalances.tsx`. What differs from the other two:

- **The file carries names.** The columns are fixed, so the dialog has no mapping step and sends the cells as typed. The product
  and the location are matched when the row is written. The preview uses the same lookups
  (`openingBalanceReferences.ts`), for the same user, so it says what the import will say.
- **A repeat must not add stock again.** The engine saves the stock of a row and its outcome in one transaction, so a job that is
  delivered twice writes each row once. A second import of the same file is a new job, so the record type itself recognises what
  is already in:

  | Row | Counts as already in when | Then |
  |---|---|---|
  | Without a serial number | A receipt of this product at this location has the same batch label. The label is in the movement's `reason`, `opening_balance_import: <label>`, and case does not matter | Skipped |
  | With a serial number | The product has a unit with this serial number, at any location and with any status | Skipped |

  This needs no table of its own. It also covers another user, a changed file, and files imported before the background import,
  which wrote the same reason. A second batch of the same products needs another label. The row importer locks the product's
  inventory settings before it looks, so two imports of one product take turns.
- **A corrected row must not count as a repeat.** The preview refuses every line of a product and location that stands on more than
  one line, also when one of the lines has another error. If one of them were imported, the corrected total would be skipped. A row
  that is skipped with another quantity than the one imported says both quantities.
- **No "update existing".** The dialog passes `skippedHint` to `RecordsImportProgress`, which then shows that text for skipped rows and
  not the advice to turn "update existing" on.
- **Locations have rules of their own.** A location at a client outside the user's scope and a van of another technician get the same
  answer as a location that does not exist, in the preview too. A van is open to its technician and its manager, as on the
  other stock screens (`isLocationWritableBy` in `packages/inventory/src/lib/scope.ts`).
- **The average cost** of a product moves with every row that has a cost. The formula is the one for stock received by hand
  (`averageCostAfterReceipt`), so all stock on hand counts, whatever import or receipt it came from. The dialog sends quantities
  without a cost last (`inImportOrder`). They therefore do not distort the average of the other rows of their file, wherever they
  stand in it. From the next import on they count as stock on hand, like any other.
