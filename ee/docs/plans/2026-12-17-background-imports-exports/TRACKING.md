# Background imports and exports: audit and progress

Goal: every import, export and report that can be heavy runs as a durable background job. In Enterprise it runs
natively in the Temporal worker, never forwarded back to a web server. In Community it runs under pg-boss, which
shares the web process, so its handlers work in small batches.

The audit was made on 2026-12-17 against `380e64591e`. Line numbers are from that commit. The split into seven cards
was approved the same day.

## Rules for this document

- Every card updates its rows here before its PR opens: status, PR number and, for an exception, the evidence.
- No row is removed. A path that is no longer worth converting becomes **dropped**, with the reason.
- A path found later is added as a new row.
- Card 7 closes the document: no row may still be **open**.

| Status | Meaning |
|---|---|
| open | Not done. The card in the row owns it. |
| converted | Runs as a durable background job, with the PR that did it. |
| verified exception | Stays as it is, with evidence that it is light or never runs in a web process. |
| dropped | Will not be done, with the reason. |

## Cards

One engine for imports and one for exports. Every import runs on the migration engine as a records import
([docs/architecture/records-imports.md](../../../../docs/architecture/records-imports.md)). Every export runs on the tenant data
export machinery from `feature/amp_export`: background export jobs, stored files, authorized downloads, expiry and download
history. Changed on 2026-12-18; before that, cards 1 and 3 each had their own run tables.

| Card | Delivers | Waits for | Status | PR |
|---|---|---|---|---|
| 1. Clients and Contacts imports | PR 1: records imports on the migration engine, for any record type. PR 2: both dialogs use it | Nothing | converted with PR 2, which is stacked on PR 1. Both are in review | Branches `feature/csv_imports_background_jobs` and `feature/client_contact_import_dialogs` |
| 2. Tickets, project tasks, stock balances | New record types on the same engine | Card 1 | Tickets converted, in review and stacked on card 1. Project tasks converted, stacked on tickets. Stock balances converted, stacked on project tasks | Branches `feature/tickets_csv_background_import`, `feature/project_tasks_csv_import` and `feature/opening_stock_records_import` |
| 3. List and REST CSV exports | PR 1: the list exports. PR 2: the REST exports. Both on the tenant export machinery ([docs/architecture/records-exports.md](../../../../docs/architecture/records-exports.md)) | Tenant data export card (`feature/amp_export`) | converted with PR 2, which is stacked on PR 1. In review | Branch `feature/list_rest_csv_exports`. The REST part is its last commits |
| 4. Accounting | Customer and item imports on the migration engine, tax imports as background jobs because they change existing invoices, exports on the tenant export machinery | Cards 1 and 3 | open | |
| 5. Jobs that still run in the web process | Invoice ZIP and email, Hudu and the co-managed export made native; operator dump streamed; tenant export verified | Card 3, `feature/amp_export` | open | |
| 6. Migration leftovers | Preflight, price book parsing, migration reports, retention for ordinary migrations; decision on the legacy asset import | `feature/amp_export` | open | |
| 7. Heavy reports | Measured reports generated in the worker; scheduled delivery made native | `feature/reports_scheduled_delivery` | open | |

Decided for later cards: how REST exports behave is decided in card 3, and the legacy asset import API in card 6.

## Imports

| Path | Limits at audit | Ran in | Disposition | Card | Status | PR |
|---|---|---|---|---|---|---|
| Clients CSV (`clientActions.ts:1796`) | 26 MB, no row limit | Web request | The dialog starts a records import. `importClientsFromCSV` is gone. At most 100,000 rows | 1 | converted | PR 2 of card 1 |
| Contacts CSV (`contactActions.tsx:1313`) | 26 MB, no row limit, one transaction | Web request | The dialog starts a records import. `importContactsFromCSV` is gone. At most 100,000 rows | 1 | converted | PR 2 of card 1 |
| Tickets CSV (`ticketImportActions.ts:411`) | 26 MB, one transaction, loads every contact in the tenant | Web request | The dialog starts a records import. `importTickets` is gone. At most 100,000 rows instead of 5,000. The preview still loads every client and contact of the tenant for matching | 2 | converted | Tickets PR of card 2 (number follows when it opens) |
| Project phases and tasks (`phaseTaskImportActions.ts:691`) | 26 MB, one transaction | Web request | The dialog starts a records import. `importPhasesAndTasks` is gone. At most 100,000 rows, 500 new phases and 200 new statuses. Assignees are told only when the user asks for it | 2 | converted | Project tasks PR of card 2 (number follows when it opens) |
| Opening stock balances (`openingBalanceActions.ts:74`) | 26 MB, one transaction, 5,000 rows | Web request | The dialog starts a records import. `applyOpeningBalanceImport` is gone. At most 100,000 rows. A repeat of the same batch label or serial number is skipped. The preview still runs in the web request: 0.4 seconds for 20,000 rows | 2 | converted | Stock balances PR of card 2 (number follows when it opens) |
| CSV tax import, validate and rollback (`ApiCSVAccountingController.ts:265, 384, 481`) | Route limit, one transaction | Web request | Convert | 4 | open | |
| Xero CSV clients and taxes (`xeroCsvActions.ts:209, 319`) | 26 MB; the client import is one transaction | Web request | Convert | 4 | open | |
| External tax batch (`externalTaxImportActions.ts:38`) | Every pending invoice, one provider call at a time | Web request | Convert | 4 | open | |
| QuickBooks item import (`qboItemImportActions.ts:82`) | Whole item list | Web request | Convert | 4 | open | |
| Stripe customer import (`stripe-import-actions.ts:66`) | About 4 Stripe calls per customer, previews again before running | Web request | Convert | 4 | open | |
| Hudu "import all" and "sync all" (`huduTenantSyncActions.ts:94`, `huduAssetImportActions.ts:95`) | Every mapped client | Web request | Convert | 5 | open | |
| Hudu daily sync | Every mapped client | Forwarded to web | Make native | 5 | open | |
| Migration preflight (`migrationActions.ts:521`) | Up to 5 million rows per entity | Web request, paged | Convert | 6 | open | |
| Price book inspect and upload (`api/migrations/price-books`) | 64 MB, parses XLSX | Web request | Convert | 6 | open | |
| Legacy asset import (`api/import/*`) | 100 MB parsed in the preview route | Preview in web; import on pg-boss in web, both editions | No screen uses it. Retire or convert, decided in card 6 | 6 | open | |
| Migration pull, convert, stage, apply | Bounded batches | Native worker | Already native | – | converted | #4704, #4732 |
| Contracts and time entries from ConnectWise and MSP Manager | Same engine as the row above | Native worker | Merged 2026-12-17 as part of the migration pull | – | converted | #4848 |
| KB article import | File and batch limits | Native worker | Already native | – | converted | #3196 |
| Xcitium devices (`xcitiumActions.ts:166`) | 200 per call | Web request | Bounded at 200 devices | – | verified exception | |
| Reference data and service type import | Standard lists only | Web request | Small fixed sets shipped with the product | – | verified exception | |
| Workflow definition import | One definition | Web request | A single document | – | verified exception | |
| 3CX history and phonebook, RMM inventory | Provider data | Forwarded to web | Integration syncs, not file imports. Follow-up to decide in card 5 | 5 | open | |
| QuickBooks REST invoice import/export (`QuickBooksService.ts:1106-1144`) | None | Web request | Stubs that return nothing | – | verified exception | |

## Exports and reports

| Path | Limits at audit | Ran in | Disposition | Card | Status | PR |
|---|---|---|---|---|---|---|
| Clients CSV (`clientActions.ts:1432`) | Browser posts the selected clients, no row limit | Web request | The list starts a background export. With nothing ticked it holds what the filters show, and the dialog says how many clients that is. `exportClientsToCSV` is gone | 3 | converted | List exports PR of card 3 (number follows when it opens) |
| Contacts CSV (`contactListPageActions.ts:88`) | All matching contacts | Web request | The list starts a background export. A client's own contact list shows only the export of that client | 3 | converted | List exports PR of card 3 (number follows when it opens) |
| Tickets CSV (`ticketExportActions.ts:225`) | Cuts off at 10,000 without saying so; a selected ticket past that point is dropped | Web request | The dialog starts a background export. The limit of 10,000 is gone, and a ticked ticket is always in the file | 3 | converted | List exports PR of card 3 (number follows when it opens) |
| Project tasks CSV (`projectTaskExportActions.ts:362`) | 10,000 | Web request | The dialog starts a background export without that limit. `projectTaskExportActions.ts` is gone. Each project shows only its own export, and the file names the project | 3 | converted | List exports PR of card 3 (number follows when it opens) |
| REST contacts, projects, time entries (`ContactService.ts:694`, `ProjectService.ts:1660`, `TimeEntryService.ts:938`) | None | Web request | Each request starts a background export, waits up to 20 seconds and then answers with the file or with `202`. MCP and the AI chat, which use a new key for every request, can fetch it too | 3 | converted | REST exports PR of card 3 (number follows when it opens) |
| REST time sheets (`TimeSheetService.ts:1594`) | None; loads entries for every sheet at once | Web request | As above. Entries and comments are read for 100 sheets at a time | 3 | converted | REST exports PR of card 3 (number follows when it opens) |
| REST assets (`ApiAssetController.ts:928`) | 50,000; loads all, then filters | Web request | As above. The database filters, and the limit of 50,000 is gone | 3 | converted | REST exports PR of card 3 (number follows when it opens) |
| REST invoices (`ApiInvoiceController.ts:757`) | Calls `list({})`, so it returns one page only | Web request | As above. The file holds every page | 3 | converted | REST exports PR of card 3 (number follows when it opens) |
| Accounting export run (`accountingExportActions.ts:343`, `ApiAccountingExportController.ts:513`, `ApiCSVAccountingController.ts:94`) | Whole batch; QuickBooks and Xero calls inside a transaction | Web request | Convert | 4 | open | |
| Accounting sync cycle | Provider data | Forwarded to web | Make native | 4 | open | |
| Invoice ZIP and invoice email | No limit on invoices; ZIP read fully into memory | Forwarded to web | Make native | 5 | open | |
| Direct AMP export (`api/migrations/export`) | Whole tenant core records in memory | Web request | Convert after `feature/amp_export` merges | 5 | open | |
| Co-managed workspace export (`ampExportHandler.ts`) | Whole workspace and files | Web request | Convert | 5 | open | |
| Tenant data export (`feature/amp_export`) | 1 GB of files | Job exists, forwarded to web on Enterprise for up to 65 minutes | Being moved into the Temporal worker on its own card, on that branch. Card 5 only verifies it | 5 | open | |
| Operator tenant dump (`tenant-export-activities.ts`) | Every table in memory, then one JSON string | Native worker | Off the web process but unbounded. Stream it | 5 | open | |
| Migration outcome and preflight CSVs (`migrationActions.ts:898`, `api/migrations/[jobId]/report`) | 100,000 rows; the route has no limit | Web request | Convert. Also check the route's permissions: it asks only for `import_export:read` and has no price book check | 6 | open | |
| Profitability report (`profitabilityReportActions.ts:1385`) | Loads all facts for the range, once per section | Web request | Measure, then convert | 7 | open | |
| Deferred revenue, contract reports, spend by profile | Not measured | Web request | Measure | 7 | open | |
| AR aging, SLA breach rate, inventory value | Not measured | Web request | Merged 2026-12-17 (#4855), after the audit. Measure | 7 | open | |
| Scheduled reports (`feature/reports_scheduled_delivery`) | One report per send | Job exists, forwarded to web on Enterprise | Make native after that branch merges | 7 | open | |
| Reports hub CSV buttons | Rows already on screen | Browser | The download costs nothing. The queries behind it are the report rows above | – | verified exception | |
| Helpdesk, SLA, project hours, warranty, inventory reports | Aggregates, or lists of at most 500 rows | Web request | Exception expected. Card 7 confirms the query time | 7 | open | |
| Checkout ledger | 5,000 | Web request | Bounded, and says when it cuts off | – | verified exception | |
| Workflow runs, events, logs, audit | Default 1,000 to 5,000 | Web request | A caller could raise the limit without bound. Now it is at most 1,000 runs or events and 5,000 log or audit rows, whatever the request says. A file that was cut off says so on screen and in `X-Export-Truncated` | 3 | verified exception | List exports PR of card 3 (number follows when it opens) |
| Usage tabs (#4731), client portal reports | Rows already loaded | Browser | Nothing is fetched for the download | – | verified exception | |
| Co-managed ticket queue CSV | No limit found in the action | Web request | Measured, then converted. The query reads the whole queue at once, so an export holds at most 100,000 tickets and is refused above that. It stops when the person who started it signs out | 3 | converted | List exports PR of card 3 (number follows when it opens) |
| REST webhook export (`ApiWebhookController.export()`), found in card 3 | – | Nowhere | No route calls it | – | verified exception | |
| Workflow run detail (`exportWorkflowRunDetailAction`) and workflow bundle export, found in card 3 | One run, one workflow | Web request | A single document | – | verified exception | |
| `GET /api/v1/workflows/export`, found in card 3 | – | Nowhere | The OpenAPI document lists it, but no route exists | – | verified exception | |
| Single invoice, quote or label PDF, single document | One item | Web request | Exception expected. Card 5 confirms a size limit for label sheets | 5 | open | |
| `migration-cli`, `scripts/*`, `import-amp-workspace.ts` | Operator machine | Own process | Never in a web process | – | verified exception | |

## Card 1, PR 1 evidence

PR 1 changes nothing on screen: both dialogs still import inside the web request. It adds the engine part, which nothing starts
yet. Measured on 2026-12-18 on a laptop that other work kept busy, with containers that belonged to this card alone.

**Enterprise, in the built Temporal worker.** A separate process uploaded 20,000 client rows (2.9 MB) and started the import. The
upload took 80 ms and the start 45 ms, and then that process exited. The worker was killed with `kill -9` after 5,016 and 12,038
rows. Each time a new worker continued at the next row, about two and a half and three and a half minutes later, once Temporal
noticed the missing heartbeat.

| Rows | Created | Skipped | Failed | Clients, locations, billing profiles, tags |
|---|---|---|---|---|
| 20,000 | 19,960 | 20 (same name in other capitals) | 20 (no name) | 19,960 of each, one per name |

**Community, pg-boss in the web process.** 20,000 rows took 508 seconds, about 39 rows per second. 100 rows took 6 seconds from
start to finish. Event-loop delay was sampled every 10 ms, so each figure includes that 10 ms:

| Mean | p50 | p99 | p99.9 | Max |
|---|---|---|---|---|
| 10.3 ms | 10.1 ms | 13.8 ms | 23.4 ms | 106.6 ms |

**Not shown by these runs.** Events sent in the moment of a kill: Redis had already trimmed them from the stream. The recovery
suite checks the same thing with an interruption between two rows: 70 rows, 70 events.

## Card 1, PR 2 evidence

PR 2 moves both dialogs to the engine, with an upload purpose, thin server actions and a progress view that knows no record
type. The old in-request import is gone. It also fixes the engine defects listed in
[PR_BODY_PR2.md](PR_BODY_PR2.md).

**Community, pg-boss in the web process, 20,000 rows.** Measured on 2026-12-18 after the engine fixes, with
`RECORDS_IMPORT_MEASURE_ROWS=20000` and `recordsImportCommunity.integration.test.ts`. This starts the import through the engine's
service, not through the dialog.

| Rows | Created | Updated | Skipped | Failed | Seconds | Event-loop delay p99 | Max |
|---|---|---|---|---|---|---|---|
| 20,000 | 20,000 | 0 | 0 | 0 | 245 | 12 ms | 38.8 ms |

**20,000 rows through the Clients dialog, in both editions.** Measured on 2026-12-19 with
`RECORDS_IMPORT_ROWS=20000` and `records-import-dialogs.playwright.test.ts`, against the development web server and, for
Enterprise, the built Temporal worker. Of every 1,000 rows one repeats an earlier name in capitals and one names a country that
does not exist. The counts on screen equal the file's, and the database holds 19,960 clients with 19,960 different names.

| Edition | Rows | Created | Updated | Already existed | Failed | Uploaded and started | Ended after |
|---|---|---|---|---|---|---|---|
| Community, pg-boss in the web process | 20,000 | 19,960 | 0 | 20 | 20 | 414 ms | 251 s |
| Enterprise, Temporal worker | 20,000 | 19,960 | 0 | 20 | 20 | 426 ms | 222 s |

**Both dialogs in a headless browser.** The same spec passes in both editions without retries: a small file, a file with a bad
row, update-existing off and on, closing and reopening during an import, a new page load, stopping, and a user who may create but
not update.

**Not run.** The two migrations on a Citus database.

## Card 2, tickets evidence

The Tickets dialog starts a records import. The engine, the progress view, the upload and the server actions are unchanged.

**20,000 rows against the file.** Measured on 2026-12-21 with `RECORDS_IMPORT_MEASURE_ROWS=20000` and
`ticketsRecordsImport.integration.test.ts`, on a laptop that other work kept busy. The case takes a CSV through the dialog's own
functions (matching, resolving, building the file), then through upload, preparation and apply to a PostgreSQL database. Both
jobs are delivered by the test, not by pg-boss or Temporal. Of every 1,000 rows one belongs to a client that the user skips, which
is therefore not sent, and one names a team without a lead.

| Rows in the CSV | Sent | Created | Updated | Skipped | Failed | Seconds |
|---|---|---|---|---|---|---|
| 20,000 | 19,980 | 19,960 | 0 | 0 | 20 | 428 |

The database holds 19,960 tickets with as many different titles and ticket numbers, 50 new contacts for the 50 names in the
file, and the one new status that two thirds of the rows name.

**Enterprise worker.** It builds with the ticket code, and `verify-migration-build.mjs` finds no server action and no Next.js
module in it.

**Citus.** The whole suite, creating each new name once included, also passes on a single-node Citus 12.1 with the combined Community and
Enterprise migrations. That run used 1,000 rows for the case above.

**Not run.** The dialog in a browser, and 20,000 rows under pg-boss and in the Temporal worker. The spec for all of it is
`tickets-import-dialog.playwright.test.ts`; `RECORDS_IMPORT_ROWS=20000` makes its last case the large one.

## Card 2, project tasks evidence

The dialog starts a records import. The engine got one optional field, `importAction`, because adding tasks takes `project:update`.
The progress view, the upload and the server actions are unchanged. Everything below was measured on 2026-12-24, on a laptop that
other work kept busy, with containers that belonged to this card alone.

**20,000 rows against the file.** `RECORDS_IMPORT_MEASURE_ROWS=20000` and `projectTasksRecordsImport.integration.test.ts`. The case
takes a CSV through the dialog's own functions, then through upload, preparation and apply to a PostgreSQL database. The test
delivers both jobs itself. Of every 1,000 rows one has no task name and is not sent. The rows are spread over 10 phases.

| Rows in the CSV | Sent | Created | Updated | Skipped | Failed | Seconds |
|---|---|---|---|---|---|---|
| 20,000 | 19,980 | 19,980 | 0 | 0 | 0 | 573 |

The database holds 19,980 tasks with as many different names and task codes, 9 new phases, and one new status.

**The dialog in a headless browser, in both editions.** `project-tasks-import-dialog.playwright.test.ts` passes without retries
against the development web server and, for Enterprise, the built Temporal worker: a row that fails, a new phase and status, the
repeated-file question, closing and reopening, an import of another project, stopping, and the tick box both ways. The assignee
has no in-app notification after a silent import and one per task after a notifying one. `RECORDS_IMPORT_ROWS=20000` makes the
last case the large one. Of every 1,000 rows one uses an image that does not exist. The counts on screen equal the file's and the
database's.

| Edition | Rows | Created | Failed | Uploaded and started | Ended after |
|---|---|---|---|---|---|
| Community, pg-boss in the web process | 20,000 | 19,980 | 20 | 919 ms | 564 s |
| Enterprise, Temporal worker | 20,000 | 19,980 | 20 | 910 ms | 406 s |

**Task codes.** `generateNextWbsCode` reads every task code of the phase for each new task, so its cost grows with the square of the
tasks in one phase. The runs above had at most 2,000 tasks per phase. One very large phase was not measured.

**Enterprise worker.** It builds with the project code, and `verify-migration-build.mjs` finds no server action and no Next.js
module in it.

**Citus.** The new suite and the engine suite pass on a single-node Citus 12.1 with the combined Community and Enterprise
migrations. That run used 1,000 rows for the case above.

**Not run.** Emails: the browser runs had email turned off.

## Card 2, opening stock balances evidence

The dialog starts a records import. The engine, the upload and the server actions are unchanged. The progress view got one optional
property, `skippedHint`, for a record type without "update existing". Everything below was measured on 2026-12-24, on a laptop that
other work kept busy, with containers that belonged to this card alone.

**20,000 rows against the file, twice.** `RECORDS_IMPORT_MEASURE_ROWS=20000` and `openingStockRecordsImport.integration.test.ts`.
The case takes a CSV through the preview and the dialog's own functions, then through upload, preparation and apply to a
PostgreSQL database. The test delivers both jobs itself. Half of the rows are quantities of 50 products on 200 shelves, half are
units of 20 products with serial numbers. Of every 1,000 rows one names no known product. The preview lists it, and it is not
sent.

| Run | Rows in the CSV | Sent | Created | Updated | Skipped | Failed | Seconds |
|---|---|---|---|---|---|---|---|
| First | 20,000 | 19,980 | 19,980 | 0 | 0 | 0 | 201 |
| Same file again | 20,000 | 19,980 | 0 | 0 | 19,980 | 0 | 196 |

After each run the quantities on hand equal the sum of the file's quantities, the units equal its serial numbers, there is one
movement per row sent, and the average cost of every product equals the cost in the file.

**Nothing is added twice.** The same suite covers the file imported again by the same and by another user, both writing at once,
the job delivered again after its end, an interruption in the middle of a row, a lost permission followed by a new run, and a
balance that the old import wrote.

**A corrected file.** The preview refuses every line of a repeated product and location, so importing the valid rows, correcting the
file and importing it again ends with the right totals. A skipped row with another quantity than the one imported gives both. The
suite covers this and passes on PostgreSQL.

**Average cost.** A row with a cost moves the average over all stock on hand, with the formula for stock received by hand. The suite
imports 100 without a cost and 20 at 4.00, uses the 100 up, and imports 10 at 6.00 under the same label. The average is then 4.67, the
same as for the same stock received by hand. It also checks this for a balance that the old import wrote.

The times above are from the final code. The Citus and worker build runs below came before the cases for a corrected file and for
the average cost, and were not repeated.

**Enterprise worker.** It builds with the inventory code, and `verify-migration-build.mjs` finds no server action and no Next.js
module in it.

**Citus.** The new suite passes on a single-node Citus 12.1 with the combined Community and Enterprise migrations and the stock
tables distributed. That run used 1,000 rows for the case above.

**Not run.** The dialog in a browser, and 20,000 rows under pg-boss and in the Temporal worker: this card had no running app. The
spec for all of it is `opening-stock-import-dialog.playwright.test.ts`; `RECORDS_IMPORT_ROWS=20000` makes its last case the
large one. It has not been executed yet.

## Card 3 evidence

Every list and REST export is a tenant export job of a new kind, with one definition per list. The co-managed queue is the only one
with a row limit of its own. Everything below was measured on 2026-12-31, on a laptop that other work kept busy, with containers
that belonged to this card alone. Memory was sampled during each run. Every file held as many rows as the database counted, and
no row twice.

**Enterprise, in the built Temporal worker,** started through a real Temporal server:

| Export | Rows | Seconds | Heap before, peak | Resident memory before, peak |
|---|---|---|---|---|
| Tickets list | 50,056 | 3.3 | 312, 357 MB | 701, 732 MB |
| REST time entries | 50,017 | 1.8 | 216, 264 MB | 1343, 1346 MB |
| REST assets | 50,031 | 19.1 | 250, 922 MB | 732, 1351 MB |

The heap of the assets run is garbage that Node had not collected yet. With a collection every second it stayed between 210 and
223 MB. With the heap limited to 448 MB the same export finished in 22.5 seconds, with a peak of 318 MB.

**Community.** The job's handler ran inside the measuring process, not under pg-boss. Event-loop delay was sampled every 10 ms, so
each figure includes that 10 ms:

| Export | Rows | Seconds | Heap before, peak | Delay p99 | Max |
|---|---|---|---|---|---|
| Tickets list | 50,056 | 3.2 | 152, 156 MB | 13.8 ms | 27 ms |
| REST time entries | 50,017 | 1.8 | 108, 140 MB | 14.5 ms | 15.5 ms |
| REST assets, CSV | 50,031 | 29.1 | 141, 445 MB | 14.7 ms | 22.9 ms |
| REST assets, JSON | 50,031 | 24.8 | 193, 426 MB | 15.1 ms | 19.9 ms |

**Community, under pg-boss itself.** A separate test run exported the tickets list through a real pg-boss queue: 50,000 rows in 5.08
seconds. The file held every ticket of the database once. The heap grew by 78 MB and resident memory by 23 MB.

**Citus.** All eight export suites pass on a single-node Citus 12.1 with the combined Community and Enterprise migrations. After the
changes for MCP, the AI chat and the exports of one project or client, five of them were run there again and pass: engine,
download, REST, contacts and project tasks.

**Co-managed queue,** measured before it was converted. Memory grows with the queue, which is why it has a limit:

| Tickets | Seconds | Heap | Resident memory |
|---|---|---|---|
| 10,003 | 0.24 | 21 MB | – |
| 50,003 | 0.84 | 65 MB | 224 MB |
| 200,003 | 3.2 | 202 MB | 868 MB |

**Worker build.** `verify-migration-build.mjs` now walks the imports of the export engine and its registry. It finds no server action
and no Next.js module in them.

**The lists in a headless browser, Enterprise edition.** `records-export-lists.playwright.test.ts` passes without retries against the
development web server and the built Temporal worker. For each list it starts the export, checks that no menu stays open over the
notice, leaves the page, comes back, downloads the file and compares its rows with the database:

| List | Rows in the file and in the database |
|---|---|
| Clients, nothing ticked | 3 |
| Contacts | 3 |
| Tickets, ticked | 3 |
| Project tasks | 2 |
| Co-managed ticket queue | 2 |

It compares one column per list: the names, or the ticket numbers. A second project does not show the first one's file, and the
Exports screen lists all five. Without `closeOnSelect` on their export action, the Tickets list and the co-managed queue fail the
menu check: the share menu stayed open and blocked the buttons of the notice.

**Not run.**

- The lists in a browser in the Community edition, under pg-boss. The same spec covers it.
- A `202` answer through a live MCP connection or AI chat. The REST suite sends keys like the ones both create.
