AMP ticket and comment exports now read PostgreSQL timestamps as text and
preserve their fractional seconds through UTC serialization. Reimporting two
comments within the same millisecond retains their chronological order.
Teams ticket searches now use the shared tenant-scoped origin lookup before
limiting results, with source-number field authorization and public-link
visibility. Bot commands, natural-language resolution, and message extensions
pass the viewer context. External Systems settings now translates Previous PSA
using the existing tickets namespace while retaining custom labels.

Validation for these three review findings: 83 tests passed across seven
focused suites, covering export timestamp precision, Teams origin visibility,
tenant isolation, filtering/limits, existing Teams handlers, action metadata,
and German settings rendering. Export query tests use compiled PostgreSQL SQL
and in-memory fixtures; they are not a live PostgreSQL round-trip claim.
No browser walkthrough, database-backed importer suite, or live worker check
was performed in this round. The latest operator instruction assigns full
browser acceptance to the pipeline; actual apply and recovery remain
unverified. No external resources were created and no push or merge occurred.

MSP Manager comment conversion now matches contact emails only when they identify
one distinct source contact. Shared addresses preserve the recorded author as
text, independent of feed order, including Users email lookups. An ambiguous
sender cannot fall through to a different contact via Users. Customer extension
fields now canonicalize EmailDomain, ReferenceId, and AccountingRefName before
conversion, retaining them in extension_json for both PascalCase and camelCase
JSON, CSV, and XLSX exports.

Validation for these two connector review findings: 111 tests passed across
seven connector suites and three browser upload route/UI/error suites. Nine
new tests cover ambiguous email order and lookup paths, plus extension fidelity
across all three input formats. Existing ConnectWise, generic CSV, and N-able
browser upload coverage passed. Diff whitespace checks passed. No browser,
live database, or service was driven in this round; actual browser apply and
current worker recovery remain unverified and assigned to the pipeline under
the latest operator instructions. These fixes do not establish card readiness.

Migration apply and failure recovery now execute all protected database work
on the same dedicated PostgreSQL session that owns their advisory lock. The
session uses application credentials and the direct DB_HOST_ADMIN /
DB_PORT_ADMIN endpoint. Its single-connection pool serializes transactions,
retains the connection while idle, and cannot reconnect. A disconnect prevents
further records, ledger entries, progress updates, or terminal-state writes;
PostgreSQL rolls back its unfinished transaction before another owner proceeds.
No transaction spans the entire import. Deployment prerequisites remain in the
AMP reference README.

Portal ticket details and REST ticket-comment responses now preserve PostgreSQL
microseconds as UTC text, matching the MSP conversation reader. Comments 800
microseconds apart retain their order when the reader selects newest first.
Document association search now finds imported source numbers through the shared
origin lookup, within the existing tenant/ticket scope. Identity redactions and
portal visibility apply before pagination and counting; duplicate origin links
do not duplicate tickets.

Validation for these review fixes: 84 tests passed across six focused suites.
Coverage includes disconnects between batches and inside savepoints, replacement
owners, serialized checkouts, handler/recovery state transitions, portal and
REST chronology, and document search permissions, redactions, visibility,
tenant isolation, and pagination. These use session doubles, compiled SQL, and
in-memory fixtures. No live PostgreSQL/PgBouncer disconnect test, importer DB
integration run, full build/typecheck, or full suite was run. Diff checks passed.

Actual browser apply and current worker health remain unverified and assigned
to the pipeline by the latest operator instruction. This round did not drive a
browser or inspect/change database or service state, and created no external
resources. Passing focused tests does not establish browser acceptance or
worker recovery; the card is not ready on that basis alone.

The Grid timeline now preserves imported comment order through its separate
conversation reader. `Comment.getAllbyTicketId` projects creation timestamps as
UTC text with PostgreSQL microseconds; the Grid sorter uses the same instant
comparator as the shared timeline. Mixed fractional precision and time-zone
offsets no longer cause lexical misordering, and IDs break only real ties.

Validation for this Grid fix: 24 tests passed across four focused suites,
including the conversation-reader SQL projection, reader-to-Grid ordering,
mixed timestamp precision, equivalent instants, and existing comment model
tests. These use compiled SQL and response fixtures, not live PostgreSQL.
No browser, database, or service was driven in this round. Actual browser apply
and current worker health remain unverified and reserved for the pipeline;
this change does not establish that the card is ready.

The preceding review fixes close two ticket-activity reader gaps. Both timeline
and activity-only actions now apply the same source-identity policy as link
panels and search. Restricted readers receive no external-link audit events;
the tenant-scoped query filters them before limiting results. This also
protects historical audit rows and removed links without rewriting audit data.

The timeline reads comment and activity timestamps as UTC text with PostgreSQL
microsecond precision, bypassing the driver's JavaScript Date truncation. Its
merge uses the existing historical timestamp comparator, preserving source
order across mixed fractional precision and time-zone offsets. Stable IDs
break ties only when the instants are equal.

Validation for these fixes: 39 tests passed in the activity action authorization,
activity reader, and timeline formatting suites. Tests cover both action
surfaces, policy failure, legacy-event SQL filtering, tenant scoping, timestamp
text projection, sub-millisecond ordering, and equivalent instants. These are
unit tests with compiled SQL and database response fixtures, not a PostgreSQL
integration run. No browser or service was driven in this round; full browser
acceptance and live worker recovery remain with the pipeline as instructed.
The card is still not ready until actual browser application is verified.

Settings > Migrations accepts complete N-able MSP Manager and ConnectWise PSA
export sets and converts them server-side before configuration, preflight,
and apply. Operators can select Generic, N-able MSP Manager, or ConnectWise
without renaming native headers or preparing an AMP package in a terminal.
Missing, duplicate, unrecognized, and oversized files produce actionable
errors. Generic CSV/XLSX and existing AMP uploads remain available.

Ticket statuses, priorities, categories, and subcategories follow the selected
board's existing configuration rules. Changing boards clears incompatible
defaults and source mappings; saved mappings reload with the same constraints.
Configuration, preflight, and application validate board consistency on the
server as well.

AMP 2.1 carries ticket dates, comment dates and authors, and searchable source
ticket numbers while retaining AMP 2.0 reader compatibility. Invalid historical
dates fall back with a warning. Source numbers use origin links, leaving Alga's
ticket number under model control. Imports preserve references and comment
visibility, create no Alga users from source authors, remain silent, and retain
ledger idempotency. Preflight and results report carried history.

The pure MSP Manager connector accepts saved JSON, CSV, and XLSX feeds. A
separate GET-only CLI pull supports paging and in-memory credentials. Its
descriptor and documentation declare omitted entities, including credential
knowledge-base items, which are never read or exported.

Migration handlers hold a tenant/job-scoped lock on a dedicated direct
PostgreSQL session across preflight and independently committed ledger batches. Redelivery resumes an
abandoned applying attempt after its worker connection closes; a live handler
excludes concurrent deliveries and reconciliation. Runner failure recovery
also covers abandoned applying attempts, including stale forwarding metadata,
while retaining configuration, staging, and identity mappings. Both migration
list and details readers expose recoverable failures. Attempt checks still
prevent late delivery or completion from overwriting a newer attempt.

The migration handler no longer writes session-wide tenant or user settings
on the shared database pool. Handler queries retain explicit tenant scoping;
the domain applier still sets audit context transaction-locally. Recovery tests
now observe context-setting calls instead of silently stubbing them, including
successive tenants, blocked preflight, failed apply, and stale deliveries.
The regression failed against the old handler; all 27 focused recovery,
preflight-recovery, and lock tests passed after the fix. This is SQL-fixture
coverage, not a real PostgreSQL connection-pool reproduction.

External-link activities retain the stable system identity and translation key
for creation, portal-visibility changes, and removal. The timeline translates
Previous PSA in the viewer's locale and preserves custom/legacy label snapshots.
The existing locale strings are reused. Removed 764 generated Vite module files
(86,270 lines), including absolute workstation paths, from the feature diff.

Ticket details and external-link lookups withhold imported identifiers and
all their derived labels and URLs when field policy hides the identity. Link
writes also refuse responses that would disclose a denied identity. The portal
appointment picker checks ticket-read permission and applies the established
board/contact/billing-profile visibility filter before limiting records or
loading origin identifiers.

Review-fix validation: 49 tests passed across six focused suites: migration
session-lock lifecycle, runner recovery, preflight recovery, apply dispatch,
external-link identity actions, and activity timeline formatting. Coverage
includes persisted abandoned claims, concurrent redelivery/reconciliation,
stale attempts, retained ledger identities, connection cleanup, translated
activity labels, and custom/legacy fallbacks. Lock tests use connection doubles
and an in-memory SQL fixture; a real PostgreSQL process-death test was not run.
The earlier 86 upload, source-selector, board-mapping, and results tests remain
recorded in the card ledger. Connector, CLI, and importer integration work is
preserved. No full suite, full build/typecheck, or CI polling was run.

Actual browser apply remains unverified; this card is not ready. The previous handoff’s
tenant-scoped, read-only check of the disposable mc5 database found both
reported migrations failed, with linked runners reporting a timeout waiting
for the application server to complete the forwarded job. The later retry has
no migration started_at. The current runner and Temporal identifiers are in the
operator handoff. Recovery is visible, but successful application is still owed.

That handoff found the app on port 3105 and local database, Redis, and Temporal
connections for the original worker. Its signal-permission checks returned
EPERM, preventing a controlled restart. This review-fix session did not
reinspect or mutate database/service state. The prior app log
recorded missing credential-vault encryption configuration; the worker build
marker predated the current branch. These are environment repair leads, not
proof of the timeout's cause. Host assistance is needed to verify the slot's
configuration and restart a consistent app/worker pair with isolated event
delivery. Shared services were not modified.

The latest operator instruction reserves the full browser walkthrough for the
pipeline; no browser was driven in this check. After environment recovery the
pipeline must upload the raw N-able feeds, exercise board selection/reset,
preflight, complete apply, inspect ticket/comment history and author display,
verify source-number search and silent behavior, and rerun idempotently.
ConnectWise remains in the browser acceptance scope. Queue acceptance and
passing route tests do not establish completed browser application.

Reading a migration no longer depends on the apply endpoint. Runner-failure
reconciliation now checks eligibility on the ordinary pooled connection and
only opens the direct locked session for a job that can actually be recovered;
an unavailable or unconfigured direct endpoint leaves configuration, details
and results readable instead of failing them, and one ineligible job no longer
fails the whole list. Apply itself keeps the strict direct-session lock, and
its deployment prerequisite is now a translated message code rather than
hardcoded English reaching the browser.

MSP Manager conversion carries a matched contact's display name alongside the
contact reference, so a comment stays attributed when that contact cannot be
imported (a duplicate email in the destination tenant, for example). The
importer records whether a comment kept its source author name or lost
attribution, both as operator-facing warnings on the outcome. The mobile
installation ticket picker now searches through the authorized REST ticket
search, so a technician quoting an imported source number finds the ticket
even when it is outside the first page.

Validation for these three review findings: 61 focused tests passed across
migration lock, runner recovery, message translation, results UI, upload
route, dispatch, preflight recovery, MSP Manager/ConnectWise/CSV connector and
mobile install-flow suites, plus the translation parity gate (10 locales, 0
errors). All three new message codes carry copy in every locale and a new test
fails if a code ships without it. One headless load of Settings >
Import/Export confirmed the migrations screen renders and lists jobs with no
read failure; that is not a browser apply claim.

A run against a real MSP Manager account is still owed. Public-schema checks
and stub-server tests do not substitute for that run. Fixtures and documentation
contain no customer exports, credentials, tenant identifiers, or local sample
paths. Workspace import safety policies remain unchanged.

Out-of-scope follow-ups:

- Map source technicians to Alga users and source queues to boards at preflight.
- Import time entries and attachment bytes into an existing tenant;
  MigrationStager continues to refuse these outside workspace import.
- After merge/deploy, the operator validates a real-account pull and counts
  before customer import and communicates the migration timeline.

No push, merge, production action, or background agent was used. Pre-existing
untracked files were preserved. This check created no external resources and
changed no database or service state. The prior handoff also records a
replacement worker that could not be signalled; host recovery should account
for it before restarting the slot.

Test-round fix (origin badge contract): the foundational commit for this card
gave the ticket origin badge its translated "Previous PSA" label for the
`psa_import` system that Part A links imported tickets to, but the source-text
contract test in packages/tickets still asserted the old literal
`systemLabel={originExternalLink?.display.label ?? null}`, so the existing
suite went red. The assertion now reads the `systemLabel` prop expression and
requires both the display-label fallback and the `externalLinks.previousPsa`
translation, so it keeps checking that the badge receives a readable label
rather than a registry key without pinning one exact formatting. No product
code changed in this round.

Full packages/tickets suite after the fix: 2587 passed, 4 failed in
TicketingDashboard.printLabels and TicketConversation.fullPageGuard. Those four
come from this sandbox's Node 25 experimental global `localStorage` shadowing
jsdom's (`setItem is not a function`); packages/tickets/src/test/setup.ts lacks
the stub that server and packages/integrations carry, and neither that setup
file nor TicketingDashboard.tsx is touched anywhere on this branch, so the gap
is identical on main and environment-only (CI runs Node 20).

Review-round fixes (two reproduced defects):

1. Localized bundle refusal was keyed to a path no locale shipped. The new
   "more than one ticket matches this number" refusal that
   `findTicketByNumberAction` returns once an imported source number can
   collide with an Alga `ticket_number` carried the key
   `features/tickets:errors.bundle.ambiguousNumber`, but the copy had been
   added under `bulk.bundle.ambiguousNumber`. `localizeActionError` found no
   entry and fell back to the English `message`, so all ten translated locales
   rendered English while the translated sentence sat unused. The copy now
   lives at `errors.bundle.ambiguousNumber`, beside the fifteen other refusals
   this action returns, in en/de/es/fr/it/nl/pl/pt/sv with the pseudo-locales
   regenerated from en. `scripts/validate-translations.cjs`,
   `tools/i18n/audit-all.cjs` and the glossary/template-parity gates pass
   (41790 keys per locale, 0 untranslated, 0 forbidden).

   `packages/tickets/src/actions/ticketBundleActions.messageKeys.test.ts` now
   guards the whole class of defect for this file: it extracts every
   `features/tickets:` message key from the action source and requires each to
   resolve in all eleven locale packs. The locale parity gate compares locales
   to each other, not code to locales, so it could not have caught this.
   Reverting the locale move reproduces the failure (all 11 locales reported
   unresolved); with the move the test passes.

2. The Part A comment-history acceptance test compared values of two different
   types. `TicketService.getTicketComments` projects `created_at` as
   microsecond text so imported history can be reordered, while a raw knex read
   goes through pg's `timestamptz` parser and always yields a `Date`, so
   `expect(compact.map(r => r.created_at)).toEqual(comments.map(r => r.created_at))`
   could never hold. The test now renders the stored instants with the same
   `to_char` projection and compares the response against those, plus the three
   literal microsecond stamps the fixture imports, which keeps the original
   intent (the response preserves each comment's own instant and order) without
   comparing text to `Date`.

   Lane result: `cd server && TEST_DB_NAME=amp_pipeline_mc5_test
   TEST_DB_PORT=5432 npx vitest run --config vitest.amp-existing.config.ts
   --testNamePattern='^(?!.*persists typed custom asset fields).*'` →
   36 passed, 1 skipped. The disposable `amp_pipeline_mc5_test` database was
   dropped afterwards.

Lane prerequisite for the one excluded test (pre-existing, not this card):
`persists typed custom asset fields through isolated Temporal forwarding` fails
in that lane as `client2.xGroupCreate is not a function`, which is
`server/src/test/stubs/redis.ts` — `server/vitest.config.ts:439` aliases the
bare `redis` specifier to a never-connecting stub unless `REAL_REDIS=1`, and
`vi.resetModules()` inside the test cannot undo a config-level alias. Run it on
its own with `REAL_REDIS=1 TEST_DB_NAME=amp_pipeline_mc5_test TEST_DB_PORT=5432
npx vitest run --config vitest.amp-existing.config.ts --testNamePattern='persists
typed custom asset fields'` → passes (5.9s), which is end-to-end evidence that
migration_apply forwarding through Temporal and Redis event publication works.
`REAL_REDIS=1` must not be set for the whole lane: the other 36 tests then bind
to the shared development Redis under the default prefix and the isolated-Redis
test fails. Both `vitest.amp-existing.config.ts` and that test predate this
branch and are unchanged by it, so the lane gap is main's, not this card's; no
config was changed here.

Environment prerequisite re-checked (read-only). The mc5 dev server
(`next dev -p 3105`, PID 82538) and its Temporal worker (PID 82540) both
started at 19:12 on 2026-12-03, one minute after `server/.env` gained
`DB_HOST_ADMIN=127.0.0.1` / `DB_PORT_ADMIN=5432`, so the live process already
carries the admin connection the apply lock requires and needs no restart.
Migration `70ceca1d-c9d9-444b-b3bc-c0fac648774f` is no longer stuck queued: it
now reads `failed` with `completed_at` 2026-12-03T16:25:31Z, which the recovery
path sets and which leaves the job re-configurable and re-preflightable. No
database or service state was changed; the only writes in this round are the
source files above.
