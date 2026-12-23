# Records imports

A records import is a CSV import that a user starts from the screen of the records themselves, such as Clients or
Contacts. It runs as a job of the migration engine: the same tables, job names, runners and ledger as an import on the
Migrations screen. Only these points differ from an ordinary migration:

| | Ordinary migration | Records import |
|---|---|---|
| Marked by | – | `migration_jobs.records_import`, set once by the server |
| Who may use it | `import_export` permission | The person who started it, with `create` (and `update`) on the records |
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
| Upload purpose `records-import` | `packages/documents/src/lib/documentUploadSessions.ts`, `server/src/lib/api/documentUploads/handlers.ts` | Internal users only, `.csv` only. The route asks for `create` on the records. The stored file is marked, and only a marked file of the same user can be imported |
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
| `fields` | The columns of the import file |
| `parseOptions` | Optional: choices that apply to the whole file |
| `createImporter` | The write code. It matches the row, checks access and writes |
| `describeRecords` | Names for the results list, limited to what the user may see now |

`server/src/test/integration/recordsImport/recordsImportEngine.integration.test.ts` registers a type that no production
file mentions and runs it through both modes.

### Worked example: tickets

The tickets import (`packages/tickets/src/actions/ticketImportActions.ts`) resolves clients, contacts, statuses, priorities
and categories on screen, and then inserts every row in one request. Moving it here touches these files:

| File | Change |
|---|---|
| `packages/tickets/src/lib/recordsImport/fields.ts` | New. `title`, `description`, `client_id`, `contact_id`, `status_id`, … with their kinds |
| `packages/tickets/src/lib/recordsImport/ticketRowImporter.ts` | New. The insert code from `importTickets`, for one row |
| `packages/tickets/src/lib/recordsImport/ticketRecordsImport.ts` | New. The definition below |
| `packages/tickets/package.json` | An export for `./lib/recordsImport/*` |
| `packages/jobs/src/lib/migrations/recordsImport/recordTypes.ts` | One import and one list entry |
| The tickets import dialog and its actions | Start the import, show its progress, and drop the in-request write. See below |
| `server/public/locales/*/msp/tickets.json` | The row messages the importer stores |
| `server/src/test/integration/recordsImport/ticketsRecordsImport.integration.test.ts` | New, and listed in `scripts/lib/citus-runtime-inventory.mjs` |

```ts
export const ticketRecordsImport: RecordsImportDefinition = {
  recordType: 'tickets',
  resource: 'ticket',
  targetEntityType: 'tickets',
  fields: TICKET_IMPORT_FIELDS,
  parseOptions: (raw) => ticketImportOptionsSchema.parse(raw), // the default board
  createImporter: createTicketRowImporter,
  describeRecords: describeVisibleTickets,
};
```

```ts
export async function createTicketRowImporter(knex: Knex, tenant: string, options: Record<string, unknown>) {
  return {
    async importRow(context: RecordsImportRowContext, values: Record<string, unknown>) {
      const access = await createRowAccess(context);
      // The access rule: a client the user cannot see refuses the row, and a missing one gets the same answer.
      if (!await access.scope.permits('client', String(values.client_id))) refuseRow();
      // Tickets have no natural key, so every row creates one.
      const ticket = await createTicketFromRow(context, values, options);
      return { outcome: 'created', message: TICKET_CREATED, recordId: ticket.ticket_id };
    },
    describeError: describeTicketRowError,
  };
}
```

In the dialog, these replace the in-request write:

```tsx
const run = useRecordsImport('tickets', { isOpen, onFinished: refreshList });

// On Start: the cleaned rows, numbered as in the user's file, and the choices for the whole file.
const started = await run.start(serializeRecordsImportFile(TICKET_IMPORT_FIELDS, rows, rowNumbers), file.name, 'skip', { boardId });
// Back to the dialog's first step, which "Import another file" shows again. A refused start stays on the preview.
if (started) resetSteps();

// The file input waits until the last import was looked up.
<Input type="file" disabled={!run.ready} onChange={handleFileUpload} />

// Instead of the dialog's own steps, for as long as `run.shown` is true. The footer works the same way.
<RecordsImportProgress idPrefix="tickets" run={run} name={{ label: t('table.title'), field: 'title' }} />
```

`name` and `detail` give the two record columns of the results their label, and the field of the file to show for a row that
was not saved. The upload, the actions and the view need no change.

Two decisions are left to that card. Creating statuses, priorities or categories from the file needs its own permission and
should happen once, before the rows. And a ticket import that is started twice creates the tickets twice, as it does today.

Project tasks and opening stock balances follow the same list of files. Nothing under
`packages/jobs/src/lib/migrations` changes except `recordTypes.ts`.
