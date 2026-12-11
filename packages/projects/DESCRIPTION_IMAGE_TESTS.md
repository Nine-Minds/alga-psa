Task description image verification

Run the focused component regressions from `packages/projects`:

```
../../node_modules/.bin/vitest run src/components/useTaskDescriptionUploadSession.test.tsx src/components/__tests__/TaskFormStartDateAndGuard.test.tsx src/components/TaskCommentImagePaste.test.tsx src/lib/taskRichText.test.ts
```

Database tests require `TASK_DESCRIPTION_TEST_DATABASE_URL` pointing at an
explicitly authorized, disposable PostgreSQL database whose name contains
`mc15`. The suite creates and drops its own `description_mc15_*` schema and
uses real transactions and locks with mocked authorization and file storage.
It does not run application migrations against a shared database.

```
cd packages/projects
../../node_modules/.bin/vitest run --config vitest.description-db.config.ts
```

The real-editor clipboard journey has a separate configuration with no shared
setup, server launch, or localhost fallback. Supply an isolated project page
in list view, an authenticated storage-state file, and an isolated runtime
fixture that removes its database and file storage after the run. All fixture
resource names must include `mc15`. Apply the session migration to that fixture
before running. The journey removes its task in `finally`; fixture teardown
must also reclaim the uploaded documents and session rows.

```
TASK_DESCRIPTION_TEST_URL=<isolated-project-page> \
TASK_DESCRIPTION_TEST_STORAGE_STATE=<isolated-storage-state-file> \
TASK_DESCRIPTION_TEST_ISOLATED=mc15 \
node_modules/.bin/playwright test --config server/playwright.task-description.config.ts
```

Chromium is headless. Port 3000 is rejected. Screenshots are written under
`test-results/task-description-mc15`. Do not run this journey in the operator's
personal environment. Browser execution for this card awaits an authorized
isolated runtime.
