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
   (`serializeRecordsImportFile`).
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

## Interruption and recovery

- A row has one outcome for good. The ledger's unique key on staged record and attempt guarantees it. Any later delivery
  starts at the first row without an outcome.
- The apply holds the engine's advisory lock on one database session and writes only through that session. A worker that
  loses the session can no longer write.
- `recoverRecordsImports` queues an import again when it shows no sign of life. It runs every five minutes and whenever the
  user opens the import. It gives up after 24 hours.
- Events are sent after a row commits. If a worker dies between the commit and the event, that event is lost. It is never
  sent twice.

## Retention

Rows, messages and the uploaded file are deleted 7 days after the import ends. The job, its counts and its identity mappings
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
| The tickets import dialog and its actions | Start the import, show its progress, and drop the in-request write |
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

Two decisions are left to that card. Creating statuses, priorities or categories from the file needs its own permission and
should happen once, before the rows. And a ticket import that is started twice creates the tickets twice, as it does today.

Project tasks and opening stock balances follow the same list of files. Nothing under
`packages/jobs/src/lib/migrations` changes except `recordTypes.ts`.
