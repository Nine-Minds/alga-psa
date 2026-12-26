## In plain words

**What a user sees.** Importing phases and tasks into a project no longer holds the screen. The user still uploads the file, maps
the columns, checks the preview and decides about people and statuses that match nothing. Import then uploads the file, and the
dialog shows how many rows are done. It can be closed and opened again, and the import can be stopped. At the end every row has a
result, with the reason if it was refused.

**New: a silent import, and it is the default.** Until now every import told all assignees. Now there is a tick box next to the
Import button, "Notify assignees about their new tasks". It starts unticked for every file.

- Unticked, nobody gets an email or a notification about the imported tasks. Automations and webhooks that react to a task being
  assigned do not run either.
- Ticked, every assignee gets an email and a notification for each of their tasks. The dialog says how many people and tasks that
  is. Additional agents of a task get an email too; the dialog counts only the main assignees.
- Automations and webhooks that react to a task being created run in both cases.

**What else changes**

- A file can hold 100,000 rows instead of 5,000. It can create at most 500 new phases and 200 new statuses.
- Rows are saved one by one. A stopped or failed import keeps the tasks it already created. Before, everything was saved at the
  end.
- A new phase or status is created just before the first task that uses it. Before, they were created first, also when no task
  that used them could be saved.
- Importing the same file twice still creates the tasks twice. The dialog now asks first when the file has the same name and the
  same number of tasks as the user's last import into this project.
- A person can run one task import at a time, across all projects. If one runs for another project, the dialog says so and links
  to that project.
- A task whose tags the user may not add, or whose description shows an image they may not share, is refused as a whole.
- If the user loses access to the project during the import, the rows that follow are refused.

**What was not done.** Opening stock balances: they come next. No exports. No undo for an import. Additional agents still get no
in-app notification, as before.

**What was checked.** The dialog was driven in a real browser, in Community and in Enterprise, with small files and with 20,000
rows. The results matched the files. No real email was sent in these checks.

**What needs a decision.** Nothing new.

This PR is stacked on `feature/tickets_csv_background_import` and shows its changes too until that merges.

## What changed

- **Engine change: `importAction`.** `RecordsImportDefinition` has a new optional field, `create` by default. Adding tasks takes
  `project:update`, and the engine only knew `create`. `assertMayImport` in `service.ts`, `authorize` in `apply.ts` and the upload
  route in `documentUploads/handlers.ts` read it. Clients, contacts and tickets behave as before. Apart from that, only
  `recordTypes.ts` changed under `packages/jobs/src/lib/migrations`.
- **Model split.** `ProjectTaskModel` imported the project model, which pulls server actions into the Temporal worker. The five
  functions it needs moved unchanged to `packages/projects/src/models/projectStructure.ts`. `ProjectModel` still offers them.
- **Importer** in `packages/projects/src/lib/recordsImport`. One row per transaction: project access, assignees, priority, phase,
  status, task, description images, tags, additional agents. An additional agent who cannot be added becomes a warning on the row.
- **Events** are published after the row commits. `PROJECT_TASK_CREATED` always, `PROJECT_TASK_ASSIGNED` only with
  `notifyAssignees`. No subscriber, event schema or payload builder changed.
- **Statuses** are looked up among the columns of the row's phase: its own if it has any, otherwise the project's. New ones are
  created in the same scope, under the lock that `createTenantProjectStatus` uses.
- **Priorities.** No constraint ties a task to its priority, so the importer checks that the priority exists.
- **Dialog.** It uses `useRecordsImport`, `RecordsImportProgress` and `RecordsImportFooter` as they are. The project page reloads
  its tasks when the dialog closes, so the results stay on screen.
- **Removed.** `importPhasesAndTasks`, `createNewStatusMapping` and their message helpers, and `IPhaseTaskImportResult`.
- **Translations** for all ten languages and the two pseudo-locales.

## Tests that moved or went

| Case | Now in |
|---|---|
| Dates, hours, numbers and grouping (`phaseTaskImportConversionAndIsolation`, deleted) | `projectTaskImportRows.test.ts` |
| A failed row does not undo the others (same file) | `projectTasksRecordsImport`: "refuses each bad row...", "leaves nothing behind..." |
| Permission to import (`phaseTaskImport.permissions`) | `projectTasksRecordsImport`: "takes the right to update projects..."; the reference data cases stayed |
| Description images (`taskDescriptionUploads`, CSV writer) | Same suite, through the row importer |
| Row messages in every language | `projectTaskImportMessages.test.ts` |
| `importAction` | `recordsImportEngine`: "asks for the action its record type names..." |

## Checked

- `projectTasksRecordsImport` and `recordsImportEngine` on PostgreSQL and on a single-node Citus 12.1 with the combined migrations. The
  other records import suites and `taskDescriptionUploads` on PostgreSQL.
- `project-tasks-import-dialog.playwright.test.ts`, headless, in Community under pg-boss and in Enterprise with the built Temporal
  worker. It also checks that the assignee has no in-app notification after a silent import and one per task after a
  notifying one.
- 20,000 rows through the dialog, on a busy laptop: 564 seconds in Community, 406 in Enterprise. See `TRACKING.md`.
- Unit, dialog and contract tests, the board field guard, the page-chrome and circular-dependency checks, the i18n checks, type checks
  of the server, projects and jobs, and the Enterprise worker build with `verify-migration-build.mjs`.

**Known cost.** `generateNextWbsCode` reads every task code of the phase for each new task. With 2,000 tasks per phase the import
kept up; a single phase with many thousands of tasks will be slower. A faster lookup is a separate change.

**Not run:** email delivery.
