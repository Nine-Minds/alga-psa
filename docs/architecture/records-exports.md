# Records exports

A records export is a file of one list or one REST collection: clients, contacts, tickets, the tasks of a project. It is a
tenant export job with an `export_kind`, so it has the same table, job name, runner, file store, seven days of life and
download history as an export of the whole workspace. Only these points differ:

| | Tenant data export | Records export |
|---|---|---|
| Marked by | – | `tenant_export_jobs.export_kind` and `request`, set once by the server |
| Who may start it | `import_export` permission | Anyone who may read the records |
| Who may watch and download it | `import_export` permission | Only the person who started it, while they may still read the records. With an API key, only through the same key (see [REST](#rest) for MCP and the AI chat). An administrator is no exception: the file can hold more than they may see |
| At the same time | One per tenant | One per person and list |
| Reads | The workspace | What that person may see at the moment the job runs |
| Shown in | Exports screen | The list it was started from, and the Exports screen |

## What happens

1. `createRecordsExport` checks the permission and the request, stores a row and queues `tenant-export`. It returns at once.
2. The job looks the person up again: still active, the API key or the connection behind it still valid, still allowed to read.
3. `runRecordsExport` opens one read-only repeatable-read transaction and writes the definition's batches to a temporary
   file. After every batch it checks for cancellation and gives up its turn of the event loop.
4. The file goes to the file store and the row becomes `completed`. A cancelled or failed export keeps no file.

In Enterprise this runs in the Temporal worker, in Community under pg-boss in the web process. An export ends with `LIMIT`
above 500,000 rows, or above the definition's `maxRows`. It never holds fewer rows than asked for without saying so.

## The parts

| Part | Where |
|---|---|
| Definition and batch helpers | `shared/lib/recordsExport/definition.ts` |
| CSV quoting, with the guard against formulas | `shared/lib/recordsExport/csv.ts` |
| JSON and CSV in the form of the REST API | `shared/lib/recordsExport/apiRecords.ts` |
| Service, registry and the writer | `packages/jobs/src/lib/migrations/recordsExport/` |
| Server actions, for every list | `server/src/lib/recordsExport/recordsExportActions.ts` |
| Download, shared with the tenant data export | `server/src/lib/migrations/exportDownload.ts` |
| `RecordsExportProvider`, mounted by `MspLayoutClient` | `server/src/components/recordsExport/RecordsExportProvider.tsx` |
| `useRecordsExport`, `RecordsExportStatus`, `RecordsExportNotice` | `packages/ui/src/components/recordsExport/` |
| REST answer | `server/src/lib/api/restExportResponse.ts` |

## Adding a list export

The engine, the service and the server actions know no list by name.

1. Write a `RecordsExportDefinition` in `packages/<feature>/src/lib/recordsExport/` and export `./lib/recordsExport/*` from the
   package. `packages/clients/src/lib/recordsExport/contactListExport.ts` is a complete example.
2. Add it to `packages/jobs/src/lib/migrations/recordsExport/recordTypes.ts`.
3. Give it a name in `RECORDS_EXPORT_LABELS` (`server/src/components/settings/migrations/migrationUi.ts`) and in
   `importExport.export.lists` of every locale.
4. On the list: `const exportRun = useRecordsExport('<source>')`, `exportRun.start(params)` on the button, and
   `<RecordsExportStatus idPrefix="<list>" run={exportRun} />` above the table. If the export starts in a dialog on a route of
   its own, the list shows `<RecordsExportNotice source="<source>" … />`.
5. Write an integration test with `server/test-utils/recordsExportHarness.ts` and list it in
   `scripts/lib/citus-runtime-inventory.mjs`.

| Part of the definition | Meaning |
|---|---|
| `source` | Its name, stored as `export_kind` |
| `origin` | `list` for a screen, `api` for REST. Neither can start the other's exports |
| `resource` | Reading it is required to start, watch and download the export |
| `parseParams` | Checks the filters or the ticked ids. The browser sends what it shows, never rows |
| `prepare` | Optional: what only the process with the caller's session can answer. It runs once, at the start |
| `open` | Returns the columns and the batches |
| `subject` | Optional: for a list that every project or client has for itself, whose list it is. Pass the same id to `useRecordsExport`. That page then shows only its own export, and the file, the Exports screen and a refusal name the project or client |
| `maxRows` | Optional: for a reader that cannot work in batches. It reads one row more than this, and the job refuses the file |
| `needsSession` | Optional: the export stops with `SESSION_ENDED` once the session that started it is gone |

Rules for `open`:

- **The same rows as the list.** Share the query with the list and do not write a second one. `clientListRead.ts`,
  `contactListRead.ts` and `ticketListRead.ts` are read by both.
- **The same access as the list.** Apply the client scope, the row rules and the redactions of `context.user` again. What
  `prepare` or the browser decided is not proof. A redacted field is blank.
- **Ids first, then batches.** Read the ordered ids and load 500 rows at a time with `recordsExportBatches`. All reads see one
  snapshot, so nothing is missed or repeated. Use `context.trx`, and `tenantDb` for every table.
- **Tags** come from `createTagTextReader` (`@alga-psa/tags/lib/tagTexts`), which checks that the person may read them.

## Code that the worker can load

A definition runs in the Temporal worker. Neither it nor anything it imports may be a server action, `next/*` or `server/src`.
A dynamic `import()` counts too. Move the query to a `lib` file and let both the action and the definition import it.
`npm run verify:migration-build` in `ee/temporal-workflows` walks the imports of the built registry and fails on any of these.

A definition that the engine's package may not import is registered by the host instead. The co-managed queue does this in
`server/src/instrumentation.ts` and, for the worker, in `co-managed-export-files.ts`. Both are needed: the web process starts
the export and the worker runs it.

Time entries and time sheets ask the registered time source for a `rest` surface. No source has one today, so both read the
tenant's own tables in either process. A source that gets one must be registered in the worker as well.

## REST

`GET /api/v1/{contacts,projects,time-entries,time-sheets,assets,invoices}/export` start an export with `origin: 'api'` and wait
for it up to 20 seconds. The caller then gets the file, as before. Otherwise the answer is `202`, with a `Location` header and:

```json
{ "data": { "export_id": "…", "status": "running", "rows": 12000,
  "status_url": "/api/v1/exports/…", "download_url": "/api/v1/exports/…/download" } }
```

- `?async=true` or `Prefer: respond-async` skips the wait.
- `GET` on `status_url` gives the state, and `expires_at` once the file is ready. `DELETE` stops the export.
- All three need the API key that started it. MCP and the AI chat make a new key for every request, so for their keys
  `credentialBehindKey` names what lasts: the OAuth grant, the agent, or the person who chats. The export is theirs as long as
  the grant or the agent is active. Code that adds another kind of one-request key has to add it there.
- An agent that started an export as another user (`act_as_user_id`) has to act as that user again to fetch it.
- A second export of the same collection by the same person waits for the first. If that takes longer than 20 seconds, the
  answer is `409` with the id of the running export.
- More rows than one export may hold: `413`.

To add one, write a definition with `origin: 'api'` that returns `apiRecordsContent(format, batches)`, and let the
controller validate the query as usual and return `restExportResponse(request, context, { source, format, params })`. Read and
redact with `createApiRecordReads` (`packages/authorization/src/rest`), which the other REST reads use too. Add the collection
to `BACKGROUND_EXPORTS` in `server/src/lib/api/openapi/routes/exports.ts`, which documents the `202`.
