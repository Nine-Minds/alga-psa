Task description image verification

Ticket-only destination authorization (mc15)

- Ticket-only document associations now enter the parent-read gate, including
  preloaded associations. Releasing source comment ownership no longer drops
  the destination ticket's read permission or record policy.
- Regression coverage uses real ticket/document authorization kernels and the
  image byte route with mocked database rows and storage. Staff allowed document
  access but denied the destination ticket cannot discover or retrieve the image;
  authorized staff receive its bytes. PostgreSQL cases retain the real handoff,
  withdrawal and discard transactions, including legacy comment attachments.
- All 326 tests passed across ten focused suites, including 170 PostgreSQL cases,
  comment paste, shared uploads and ticket create/duplicate regressions. Three
  new authorization cases fail against the original implementation. Migration
  up/down/repeated-up passed; lint against origin/main reports zero violations.
- Removed the disposable `description-ticket-gate-mc15` PostgreSQL container and
  its storage. No application browser ran: clipboard/rendering verification still
  requires an authorized isolated runtime. No shared infrastructure was changed.

Destination ownership fixes (mc15)

- Task/template promotion now removes the association inherited from the source
  comment when releasing comment ownership. A private source ticket can no
  longer bypass destination project access. Destination and unrelated durable
  associations remain intact; document/file contents and URLs are unchanged.
- Ticket creation and duplication acquire independent ownership of comment-owned
  images through the same transaction helper. Source audience/read/update and
  destination sharing checks precede promotion. Ownership locks serialize it
  with withdrawal; failed transactions restore source ownership and associations.
- 354 tests passed across ten focused suites, including 170 isolated PostgreSQL
  cases. New coverage checks private source-ticket access after task/template
  promotion, ticket and task comment handoffs, legacy attachments, source
  withdrawal, cancellation, independent associations, denials, rollback and
  competing save/withdrawal transactions. Description/form/comment paste,
  shared uploads, ticket creation/duplication and translation regressions pass.
- The database suite uses real transactions, ownership lifecycle and parent-read
  helpers with mocked policy decisions and storage. Migration up/down/repeated-up
  tests pass; `node scripts/ci/migration-lint.mjs --base origin/main` reports zero
  violations. Browser clipboard/image rendering remains blocked by the absence
  of an authorized isolated runtime. No application browser was launched.
- Removed the disposable `description-ownership-fix-mc15` PostgreSQL container
  and its storage, and verified that the container no longer exists.

Ticket-comment ownership and handoff verification (mc15)

- Description saves now release both ticket-comment ownership records after
  source audience/read and destination sharing checks succeed. Ownership row
  locks serialize sharing with comment withdrawal; denied or rolled-back saves
  retain the original ownership. Existing associations still require sharing
  authorization before releasing comment ownership.
- The ticket-handoff component test uses a stable translator, matching adjacent
  form suites, and flushes the initial user lookup before pasting. This prevents
  repeated background lookups and pasting before the uploader has a user.
- 269 tests passed across six focused suites: 155 isolated PostgreSQL cases,
  107 description/form/comment/serialization cases, and seven shared upload
  cases. Database coverage includes ticket-comment withdrawal, legacy ownership,
  existing associations, templates, denied sharing, rollback and concurrent
  save/withdrawal, plus migration up/down/repeated-up. Authorization decisions
  and storage are mocked; comment lifecycle checks and transactions are real.
- Migration lint against origin/main reports zero violations. No browser or
  application runtime ran; clipboard rendering and image loading remain blocked
  until an authorized isolated runtime is available.
- Removed the disposable `description-ticket-owner-mc15` database container and
  its storage after verification.

Comment ownership and team retry review (mc15)

- Saving a comment-owned image into a description now requires document
  read/update and destination association permission even when that task already
  has an association. The save transaction releases exclusive comment ownership
  only after authorization succeeds. Comment-only images retain audience checks;
  failed saves retain ownership. Saved description images survive both hard and
  soft comment deletion, description removal and editor cleanup.
- Create retries reconcile the persisted team, including removal, switching back
  to an earlier team, lost responses and permission errors. Removing the team
  preserves the latest primary; agent reconciliation applies the form selections.
- 312 tests passed across nine focused suites, including 139 isolated PostgreSQL
  cases, migration up/down/repeated-up, task form recovery, description/comment
  uploads, shared uploads, template localization, REST and document authorization.
  Database cases exercise the real comment lifecycle gate and comment deletion,
  with mocked document policy/storage and a minimal task-model adapter.
- Migration lint against origin/main reports zero violations. Browser clipboard
  execution remains blocked: no authorized isolated application runtime exists.
  The disposable description-ownership-mc15 container and its storage were
  removed, and absence of the container was verified.

REST authorization and create-retry review (mc15)

- REST create/update retain the verified API key for document and association
  policy, and require the effective user and delegated principal to hold
  document permissions. Expected sharing refusals return 403; unavailable
  images return 400. Unexpected failures remain server errors.
- Create retries reconcile persisted additional agents with the current form,
  including removals, lost assignment responses and returned permission errors.
- 285 tests across 10 focused suites passed, including 123 isolated PostgreSQL
  cases, migration up/down/repeated-up, comment paste, shared uploads and all
  11 locales. One ticket-handoff paste test failed during the combined run;
  all 32 form tests passed on the isolated rerun. REST tests use the real sharing
  helper and delegated permission gate with mocked SQL and policy decisions;
  separate document tests exercise API-key narrowing through the real kernel.
- Migration lint against origin/main reports zero violations. The disposable
  task-description-fixes-mc15 container and its volume were removed. Browser
  execution remains deferred: no authorized isolated runtime is available.

Portal access and absolute upload URLs review (mc15)

- Portal document lists, counts, folders and download resolution now apply the
  shared task-parent and description-field authorization, including when a
  document also has a direct client association.
- Description validation and association recognize absolute image URLs only
  on configured application origins. Nested rich blocks, Markdown and legacy
  JSON keep their original URLs and order. Committed uploads leave session
  ownership before discard/reconciliation, preserving subsequent image reads.
- 249 focused tests passed across eight suites, including 119 isolated PostgreSQL
  cases, comment paste, description/form sessions, shared uploads, authorization
  and localization. One task-form paste test timed out during the concurrent run;
  all 26 cases in that suite passed when rerun alone. Seven portal cases also
  passed after adding a second client association to test bypass prevention.
- Migration lint against origin/main reports zero violations. PostgreSQL tests
  use real transactions and tenant joins with mocked authorization decisions,
  storage, authenticated portal context and the unrelated comment-attachment
  filter. Browser execution remains blocked by the missing isolated runtime.
- The disposable `description-review-fixes-mc15` container and its volume were
  removed, and the container's absence was verified.

Run the focused component regressions from `packages/projects`:

```
../../node_modules/.bin/vitest run src/components/useTaskDescriptionUploadSession.test.tsx src/components/__tests__/TaskFormStartDateAndGuard.test.tsx src/components/TaskCommentImagePaste.test.tsx src/lib/taskRichText.test.ts
```

Database tests require `TASK_DESCRIPTION_TEST_DATABASE_URL` pointing at an
explicitly authorized, disposable PostgreSQL database whose name contains
`mc15`. The suite creates and drops its own `description_mc15_*` schema and
uses real transactions and locks with mocked authorization and file storage.
Create/update action cases use the real action boundaries and a minimal SQL
task-model adapter. Coverage includes delete-permission denial, pending-image
privacy after save, retry edits, and a database failure after storage deletion.
Discard intent commits before storage cleanup, so rollback cannot revive a
discarded upload. Committed tasks remain recoverable after unused drafts close.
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

Review-fix verification (mc15)

- Focused project/component, comment paste, shared upload-session, document
  authorization, permission-message and mobile description tests passed.
- All 25 PostgreSQL cases passed in the disposable
  `description-review-pg-mc15` container; the container was removed afterward.
- Mobile tests used temporary local test dependencies because this checkout
  lacks the Expo TypeScript base and React test renderer. No dependency or
  lockfile changes were retained for that verification.
- Clipboard paste, actual image loading and placement in a running browser
  remain unverified until the isolated runtime above is supplied.

Follow-up review fixes (mc15)

- Committing referenced description uploads requires document read/update RBAC
  as well as the existing project/task and document record authorization.
  These new images become client-visible in the save transaction; unused
  drafts stay private. Existing document client scope and read RBAC still
  apply when serving the image. Previously saved documents are not changed.
- New associations emit DOCUMENT_ASSOCIATED and DOCUMENT_UPDATED after commit.
  The workflow idempotency key uses the association ID; save retries do not
  emit duplicate association events. Rolled-back saves emit neither event.
- Kanban, list and task-section portal readers use RichTextViewer. Workflow
  description replacement clears stale rich blocks when the submitted Markdown
  changes; equivalent projections retain their editor structure. Thrown discard errors
  use the translated cleanup message and retain uploads for retry.
- 124 tests across 11 focused suites passed: project form, description/comment
  paste, shared upload session, rich-text Markdown, portal readers, document
  authorization, workflow replacement and 27 PostgreSQL cases. The PostgreSQL
  fixture uses real transactions/locks with mocked RBAC and storage; document
  client-scope tests use the real authorization kernel with mocked SQL.
- The disposable `description-review-fixes-mc15` PostgreSQL container and its
  storage were removed. No shared infrastructure or customer data was changed.
- Browser clipboard paste and image loading remain blocked: no authorized
  isolated TASK_DESCRIPTION_TEST_URL is configured. No browser was launched.

Description compatibility and recovery review (mc15)

- Workflow and REST updates preserve rich content for unchanged Markdown.
  Markdown-only replacements reload standalone image blocks in order.
- Task duplication and template application associate referenced image documents
  with the destination task in its transaction. Sharing requires document
  read/update and destination association permission; pending/foreign images
  are rejected. Existing document visibility is preserved. Opportunity template
  conversion carries its authenticated actor through the same path.
- Further pastes after a committed save use a new server upload session, including
  after linking/cleanup failures or a lost response. Previous sessions remain
  tracked for cleanup; explicit upload denials do not prevent cancellation.
- Focused regressions cover REST/workflow compatibility, client scope, real task
  duplication, nested/legacy image references, rollback, and continued paste.
  Browser clipboard execution still requires the isolated runtime above.
- 150 tests across 11 focused suites passed, including 40 PostgreSQL cases.
  The disposable `description-copy-review-mc15` container and its storage were
  removed. No app browser or shared infrastructure was used.

Parent access, cleanup concurrency and CSV review (mc15)

- Document reads now require a readable associated task/project, including portal
  contact scope, active projects, task visibility and inline description fields.
  Internal readers also respect project decisions and field redactions. Copies
  remain readable through an authorized destination task; document policy still
  applies independently.
- Discard uses session, document and file row locks. A PostgreSQL regression
  pauses storage deletion while unrelated writes to tasks, both comment tables,
  documents and associations complete in the same and another tenant. Discarded
  pending images cannot be reused by their uploader; authorized cleanup can retry.
- CSV export retains image captions and URLs, including nested and image-only
  descriptions. Tests exercise the export action and CSV escaping as well as the
  text projection helper; ordinary previews keep their existing behavior.
- 198 tests across 10 focused suites passed, including 42 PostgreSQL cases,
  task form/description/comment paste, shared upload sessions and document access.
  PostgreSQL authorization tests use real tenant-scoped joins with mocked policy
  resolution and storage; no application runtime or real storage provider ran.
- The disposable `description-review-pg-mc15` container was removed after testing.
  Browser clipboard/image-loading verification remains blocked by the missing
  authorized isolated runtime and authenticated browser state. No browser ran.

Linked-task entry points, copy writers and search privacy review (mc15)

- The ticket linked-task badge receives the MSP description adapter and carries
  its current data source into the drawer outlet. Restricted sources stay
  restricted. Component coverage opens the badge and renders the detached drawer.
- Workflow task duplication and CSV task import use the existing authorized image
  association helper in the destination transaction/savepoint. PostgreSQL cases
  cover destination-only readers, document read/update/association denial,
  record denial, pending uploads and foreign-tenant URLs, with task rollback.
- Document access and search share the pending-upload ownership check. Ordinary
  staff cannot discover another user's unsaved image metadata; discarded images
  stay hidden even from the uploader. Saved images resume normal search policy.
- 214 focused tests across 18 suites passed, including 57 PostgreSQL cases,
  task form/description/comment paste, shared upload sessions, composition,
  document/search authorization, CSV import/export and workflow replacement.
  The shared upload suite requires jsdom; an initial Node-environment invocation
  failed before exercising the hook and passed when rerun with jsdom.
- Database tests use real transactions, locks and tenant joins with mocked
  authorization decisions, workflow actor resolution, file storage and minimal
  task-model adapters. No full application build or real storage provider ran.
- The disposable `description-writer-review-mc15` container and its storage were
  removed. Browser clipboard/image-loading verification remains blocked by the
  missing authorized isolated runtime and authenticated state. No browser ran.

Mixed-image saves and tenant erasure review (mc15)

- Create/update transactions now commit pending uploads and then authorize and
  associate copied images. PostgreSQL regressions cover mixed images, denied
  sharing rollback, retry, reload, destination-only access, idempotent events,
  and preservation after discard.
- Description upload sessions are registered in the shared tenant deletion
  manifest and the enterprise activity's golden order, with explicit inclusion
  tests for both consumers.
- 200 tests across 10 focused suites passed, including 76 PostgreSQL cases,
  description/form/comment paste, shared upload sessions, and tenant manifests.
  The disposable `description-mixed-review-mc15` PostgreSQL container and its
  volume were removed. Database tests use mocked authorization and storage.
- Browser clipboard/image-loading verification remains blocked by the missing
  authorized isolated runtime. No browser was launched.

Ticket handoff and wizard localization review (mc15)

- Quick Add ticket creation now transfers referenced task-description uploads
  to ticket associations inside the ticket transaction. It checks the source
  session, document sharing and destination ticket permissions, takes session
  locks before document locks, and releases only the transferred draft IDs.
  URLs and nested block ordering remain unchanged. Task cancellation preserves
  the ticket's image, and later task saves retain authorized ticket access.
- Cleanup also protects persisted ticket attributes from older writers that
  omitted associations. Template wizard image-sharing denials now carry the
  existing descriptionImages translation key; ticket handoff denials use it too.
- 145 tests passed across eight focused suites: description sessions, TaskForm,
  task-comment paste, serialization, shared upload sessions, ticket actions,
  ticket errors and template localization (all 11 locales). The new component
  case covers creating a ticket from unsaved blocks and keeping it on discard;
  action tests check handoff placement inside the ticket transaction and rollback.
- Added 18 PostgreSQL cases for ticket ownership, rollback/retry, permissions,
  save/discard ordering, legacy references and wizard errors. Database execution
  is blocked in this round: the disposable PostgreSQL container was ready, but
  connections to its published loopback port timed out, and the elevated retry
  request failed. These new database cases have not been executed. The temporary
  description-ticket-mc15 container and its volume were removed.
- Browser clipboard paste and image loading remain unverified: no authorized
  isolated runtime or authenticated browser state is available. No browser ran.
