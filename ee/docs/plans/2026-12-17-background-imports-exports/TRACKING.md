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

| Card | Delivers | Waits for | Status | PR |
|---|---|---|---|---|
| 1. Clients and Contacts imports | Both dialogs in the background, the import run tables and the recovery that card 2 reuses | Nothing | converted | Branch `feature/csv_imports_background_jobs` |
| 2. Tickets, project tasks, opening balances | The same for these three imports | Card 1 | open | |
| 3. List and REST exports | Export runs, stored files, authorized downloads, expiry; all list and REST exports | Card 1, `feature/amp_export` | open | |
| 4. Accounting | Export batches, CSV tax, Xero clients, external tax, QuickBooks items, Stripe customers | Cards 1 and 3 | open | |
| 5. Jobs that still run in the web process | Invoice ZIP and email, Hudu and the co-managed export made native; operator dump streamed; tenant export verified | Card 3, `feature/amp_export` | open | |
| 6. Migration leftovers | Preflight, price book parsing, migration reports; decision on the legacy asset import | `feature/amp_export` | open | |
| 7. Heavy reports | Measured reports generated in the worker; scheduled delivery made native | `feature/reports_scheduled_delivery` | open | |

Decided for later cards: how REST exports behave is decided in card 3, and the legacy asset import API in card 6.

## Imports

| Path | Limits at audit | Ran in | Disposition | Card | Status | PR |
|---|---|---|---|---|---|---|
| Clients CSV (`clientActions.ts:1796`) | 26 MB, no row limit | Web request | Convert | 1 | converted | Card 1 |
| Contacts CSV (`contactActions.tsx:1313`) | 26 MB, no row limit, one transaction | Web request | Convert | 1 | converted | Card 1 |
| Tickets CSV (`ticketImportActions.ts:411`) | 26 MB, one transaction, loads every contact in the tenant | Web request | Convert | 2 | open | |
| Project phases and tasks (`phaseTaskImportActions.ts:691`) | 26 MB, one transaction | Web request | Convert | 2 | open | |
| Opening stock balances (`openingBalanceActions.ts:74`) | 26 MB, one transaction | Web request | Convert | 2 | open | |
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
| Clients CSV (`clientActions.ts:1432`) | Browser posts the selected clients, no row limit | Web request | Convert | 3 | open | |
| Contacts CSV (`contactListPageActions.ts:88`) | All matching contacts | Web request | Convert | 3 | open | |
| Tickets CSV (`ticketExportActions.ts:225`) | Cuts off at 10,000 without saying so; a selected ticket past that point is dropped | Web request | Convert and fix | 3 | open | |
| Project tasks CSV (`projectTaskExportActions.ts:362`) | 10,000 | Web request | Convert | 3 | open | |
| REST contacts, projects, time entries (`ContactService.ts:694`, `ProjectService.ts:1660`, `TimeEntryService.ts:938`) | None | Web request | Convert | 3 | open | |
| REST time sheets (`TimeSheetService.ts:1594`) | None; loads entries for every sheet at once | Web request | Convert | 3 | open | |
| REST assets (`ApiAssetController.ts:928`) | 50,000; loads all, then filters | Web request | Convert | 3 | open | |
| REST invoices (`ApiInvoiceController.ts:757`) | Calls `list({})`, so it returns one page only | Web request | Fix and convert | 3 | open | |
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
| Workflow runs, events, logs, audit | Default 1,000 to 5,000 | Web request | Exception expected. Card 3 confirms a caller cannot raise the limit without bound | 3 | open | |
| Usage tabs (#4731), client portal reports | Rows already loaded | Browser | Nothing is fetched for the download | – | verified exception | |
| Co-managed ticket queue CSV | No limit found in the action | Web request | Measure | 3 | open | |
| Single invoice, quote or label PDF, single document | One item | Web request | Exception expected. Card 5 confirms a size limit for label sheets | 5 | open | |
| `migration-cli`, `scripts/*`, `import-amp-workspace.ts` | Operator machine | Own process | Never in a web process | – | verified exception | |

## Card 1 evidence

Measured on a laptop with Docker; the PostgreSQL, Redis and Temporal containers belonged to this card alone.

**Enterprise, native in the Temporal worker.** A separate process uploaded 20,000 client rows (each with a
location, phone, client-since date and a tag; 20 duplicates and 20 invalid rows) and queued the job. Upload took
0.55 s and queuing 43 ms, and then that process exited. The built worker (`dist/.../worker.js`, task queue
`alga-jobs`) logged `Executing native handler … csvImportHandler` and ran at about 29 rows per second, with a
resident size of 420 to 810 MB.

The worker was killed with `kill -9` twice:

- After the first kill, Temporal's retry arrived a few seconds before the dead worker's 90-second lease ran out.
  It found the run held and ended, which would have left the import waiting for recovery. That is fixed: a
  delivery now watches a held lease and takes the run over once the lease runs out. Recovery then queued the
  stranded run again.
- After the second kill, Temporal retried on its own (attempt 2, new process) and continued at row 5,192.

Final result: 19,960 created, 20 skipped, 20 failed. There was exactly one client, one location, one tag mapping
and one billing profile per name, a single tag definition, and two `jobs` rows, both completed.

**Community, pg-boss in the web process.** The same handler, under the real `PgBossJobRunner` in the test process,
imported 20,000 such rows in 721 s, about 28 rows per second. Event-loop delay was sampled at 10 ms resolution,
so every figure includes that 10 ms:

| Mean | p50 | p99 | p99.9 | Max |
|---|---|---|---|---|
| 10.5 ms | 10.2 ms | 15.7 ms | 23.8 ms | 129.2 ms |

At p99 the import added less than 6 ms to every other request in that process. The single 129 ms pause was the
worst in 12 minutes.

**Limits.** At these rates, 100,000 rows take about an hour, well inside the four-hour activity limit.

**Citus.** The migration, the recovery suite and the permission suite ran on `citusdata/citus:12.1` with the
combined migrations. The permission suite found that the existing check "may this user use this tag" joined
coordinator-local tag tables to distributed clients and contacts, which Citus refuses. For client and contact tags
it is now asked in two steps.

## What card 1 leaves for card 2

- `csv_import_runs` and `csv_import_rows` hold any kind of import. `entity_type` has no database check.
- `shared/lib/csvImport/runStore.ts` owns upload, start, lease, progress, cancel, recovery and retention.
- `packages/jobs/src/lib/handlers/csvImportHandler.ts` runs the rows. A new importer implements `CsvRowImporter`
  (`packages/clients/src/lib/csvImport/rowAccess.ts`) and is added to its `IMPORTERS` map. The server actions map entity
  types to permissions in `packages/clients/src/actions/csvImportActions.ts`.
- `packages/clients/src/components/csvImport/` has the progress and results view.
- `server/test-utils/csvImportHarness.ts` drives an import through the real store and handler in database tests.
