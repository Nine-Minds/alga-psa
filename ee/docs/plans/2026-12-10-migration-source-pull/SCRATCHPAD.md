# Scratchpad — Pulling migration sources from the source system

## Why this plan exists (2026-12-10)

The first production imports after background conversion shipped all stalled at
the same place: getting a correct export. What went wrong, with identifiers
removed:

- A workbook built with Excel's OData connector had four of seven required
  feeds, the plain `Tickets` table in place of `TicketsView`, sheet names with
  Excel's ` (2)` suffix, and after sheets were deleted, a thousand blank rows on
  each remaining sheet. Excel cells also cap at 32,767 characters.
- The connector's worksheet matching (name, then columns at 50%) took sheets
  that merely reference a feed for the feed itself, so the errors named the
  wrong feeds. Fixed separately in PR #4724.
- A licensed desktop Excel is required for the OData route; an unlicensed
  install opens view-only and the browser Excel has no OData connector. Google
  Sheets has none either.
- A ConnectWise database export needed a SQL client, a TDS 8.0 capable driver
  (`encrypt=strict`), an allowlisted source address, and six queries that took
  several rounds to get right.

## ConnectWise query lessons to carry into `connectwise/queries.ts`

- The reporting view for service tickets is too slow to export and one export
  from it truncated mid-row. Read base tables (`SR_Service`, `SR_Status`,
  `SR_Urgency`, `SR_Board`, `SR_Detail`, `Company`, `Company_Address`,
  `Contact`, `Config`, `Manufacturer`).
- The view's description column is every discussion note concatenated. The
  ticket description is the first note with the problem flag, by `OUTER APPLY`.
- `Contact_RecID = 0` means none: `NULLIF(Contact_RecID, 0)`.
- Notes come from `SR_Detail`; the internal flag is the internal-analysis flag.
- Emit timestamps as `CONVERT(varchar(19), col, 126) + 'Z'`.
- Contacts came from the contact reporting view in the manual export; confirm
  whether the base table plus its communication rows gives the same email and
  phone before fixing the statement.
- Row counts from the proven manual export are the acceptance reference for the
  puller's output (kept in the ticket, not here).

## Existing pieces to reuse

- `packages/migration-cli/src/mspmanagerPull.ts` — the pull: feeds list
  (`MSPMANAGER_PULL_FEEDS`), paging to a short page, API key or Basic, origin
  and base-path restriction on paging links, redirects refused. Its docs say no
  real-account run has been performed.
- `packages/core/src/lib/net/safeFetch.ts` — outbound URL policy with address
  classification and connection pinning. Its header notes two other copies of
  the address ranges; the SQL guard should share the classifier, not add a
  fourth.
- `packages/jobs/src/lib/handlers/migrationPrepareHandler.ts` — claim with
  heartbeat and stale takeover (`preparationClaim.ts`), `CLAIMABLE_STATES`,
  failure/reject writers. `migration_pull` should mirror the claim pattern.
- `packages/jobs/src/lib/migrations/sourceTypes.ts` — the source type
  vocabulary shared by dialog, endpoint and worker. The puller registry keys
  off it.
- `packages/jobs/src/lib/migrations/migrationSourceFiles.ts` — streaming
  storage → disk. The storage sink is its mirror image.
- `server/src/app/api/migrations/jobs/route.ts` + `migrationJobCreation` — job
  creation from file ids; gains the connection branch.
- Tenant secret provider (`getTenantSecret` / `setTenantSecret` /
  `deleteTenantSecret`), already reachable from the worker.

## Design notes

- **Why files, not rows.** A puller could feed the connector rows directly and
  skip storage. It does not, because stored files make conversion retries free,
  keep evidence of what the source returned, and keep one conversion path.
- **Why not put credentials in the job payload.** Temporal stores workflow and
  activity inputs in history, which is retained and readable by operators of
  the Temporal cluster.
- **Why the check is not a separate button.** A browser-triggered test would run
  from the web pod; the pull runs from the worker. The two can have different
  egress, and a test that passes where the pull fails is worse than no test.
- **Connectors stay pure.** `docs/reference/amp/connectors.md` states a
  connector never holds credentials or touches the network. Pullers live in a
  separate package for that reason.

## Deployment facts to check before each phase

- The production worker was missing its storage provider settings on the first
  real conversion (`STORAGE_DEFAULT_PROVIDER`, `EDITION`); fixed in the config
  repo on 2026-12-10. Treat worker configuration as part of acceptance.
- Worker deploys go through the `temporal-worker-ci-cd` workflow and the chart
  in the config repo. The standalone `temporal-worker-deploy` template installs
  a different chart and must not be used.
- Unknown: whether worker egress leaves from stable addresses (open question 3)
  and whether outbound TCP to arbitrary ports is permitted at all.
- Unknown: TDS 8.0 strict support in the Node SQL Server driver version we
  would ship. Verify with a container before C05.

## Related defects not fixed by this plan

- Conversion of very large exports fails with `Invalid string length`
  (`canonicalContentSha256` joins every row into one string). A full-size
  ConnectWise pull will hit it. Belongs with the background-conversion plan.
- Contacts without an email are skipped by the converter. A pull does not
  change that; it will be more visible because nothing was hand-filtered.
- The migration UI's error mapping matches on server error messages, which
  production builds mask. PR #4724 made the masked case legible; the pull API
  should return codes, as the upload API does, and not repeat the pattern.

## Decisions from the owner (2026-12-10)

1. Connections are saved, not deleted after the pull. Reasons given: a Temporal
   retry needs the credential again, and re-pulls for delta imports are wanted.
   The dialog must say explicitly where credentials are stored.
   - The request said "hashed". A hash cannot be presented to the source, so
     the PRD specifies encrypted-at-rest in the tenant secret provider and
     tells the UI copy not to say "hashed". Flag this in review.
   - Delta already works at the import end: the connectors document that
     previously imported records are skipped, not updated, when the source
     account key is kept. Pull again relies on that; it does not add update
     semantics.
2. ConnectWise over SQL only; the form asks for every login input.
3. Publish outbound addresses in the instructions (see the egress finding).
4. Filtering in phase 1: pull since a date, and exclude boards.
5. Private-address setting is built now.
6. No ceiling on pull size or duration.

## Egress finding (2026-12-10)

- Worker deployment: no node selector, no egress gateway in the cluster.
- Two worker pods on two nodes each reported a different public address,
  repeatably, so outbound traffic is NAT'd per node.
- Nodes have private addresses; the public ones were observed from inside the
  pods, not read from node metadata. Only two nodes were sampled, so the full
  set and whether it is one contiguous block are not established.
- Follow-up the same day: sampled one pod on nine of eleven nodes. Nine
  distinct public addresses across four unrelated address blocks; five nodes
  share one /26-sized neighbourhood, the rest are scattered. There is no single
  range to publish, and whether any block is allocated to us (rather than to
  the hosting provider's other customers) is not known. Two nodes had no pod
  that could be sampled.
- Consequence: "the" outbound address is a set that changes with scheduling.
  It must be fixed (egress gateway or pinned pull workers) before a customer is
  asked to allowlist anything. Remaining open question in the PRD.

## Why a review step

Filtering by board needs the list of boards, which only exists after
connecting. That forces a pause between check and pull. The same pause is where
the counts are shown and where the conversion limits are compared, so a pull
that cannot be converted is stopped before it copies anything.

## Why parts

Object storage cannot append. One object per feed means a retry rewrites the
whole feed and a large feed can pass the storage file limit (500 MiB). Bounded
part objects make resume trivial (the checkpoint is "next part, from this
position") and remove the size bound from the pull. The cost is an assembly
step in `migration_prepare`: for CSV, parts after the first drop their header;
for OData JSON, the `value` arrays are merged while streaming.

## Size facts that shape the limits

- One real source: about 167,000 tickets and 540,000 ticket notes; the notes
  file was 162 MB as CSV, the whole set 280 MB.
- `AMP_LIMITS.rowsPerEntity` is 500,000 and `rowsPerPackage` 2,000,000 today;
  C08 (streaming conversion) and C09 (raised limits) of the background
  conversion plan are not implemented.
- Converting a 57 MB set used about 800 MB of memory; the 280 MB set failed
  with `Invalid string length` after 1.5 GB.
- First real MSP Manager pull: about 10,000 records in 337 requests, roughly
  15 minutes at 30 records per request. A 500,000-record account at that rate
  is on the order of half a day, which is why there is an idle timeout and no
  total limit.
- One response body was 724 KB raw; text over 64 KiB is now shortened by the
  converter (PR #4724).

## Referential closure under filtering

With PR #4724 a reference to a row the converter skipped is handled, but a
reference to a row that was never in the files is still left for the validator
and rejects the package. A since-filtered pull that fetched comments by their
own date would produce exactly that. Hence FR11: comments follow the selected
tickets, never their own date.

## Outbound address helper (decided 2026-12-10)

- Owner's call: do not pin workers or add an egress gateway. Show the operator
  the address to allowlist at the moment they connect; if a deployment moves
  the worker mid-import, that is accepted.
- The address that matters is the pull runner's (the Temporal worker in EE),
  not the web server's. The dialog is rendered by the web server, so the
  runners have to publish their addresses somewhere the web server can read:
  a small heartbeat table or the existing Redis.
- With two worker replicas either pod can pick up a job, so the tab shows every
  live runner's address, not one.
- A pod cannot see its NAT address from inside; it has to ask an endpoint
  outside the cluster. A request to our own hosted site would hairpin inside
  the cluster and report the wrong thing. The endpoint is a deployment setting.
- The review step splits the job into two activities, which can run on
  different pods. The check passing from one address does not prove the pull
  will leave from the same one; FR34c covers the case.

## Egress proxy (prepared 2026-12-10, not applied)

- Lives in the cluster configuration repository under `pull-egress-proxy/`,
  with a README covering design, security model, setup, verification and what
  was and was not tested.
- Squid, CONNECT tunnels only, basic authentication, private destinations
  refused, two pods pinned by node label, ClusterIP service on port 3128 in the
  worker's namespace.
- Its configuration was run locally in a container: authenticated tunnels to
  port 443 and to a non-standard port succeeded; no credentials gave 407; plain
  GET and private, loopback, metadata and service-network destinations gave
  403. No SQL Server connection has been made through it.
- What the product needs from this plan: FR34e and FR34f. The proxy answers
  407 for bad proxy credentials and 403 for a refused destination; map those.
- The worker reaches the proxy in clear text inside the cluster (the proxy pod
  has no mesh sidecar). The proxy password is exposed on that hop; the
  customer's credentials are not, since they travel inside the TLS tunnel.

## For the implementer

- All six commit groups are in scope for one run; see "Implementation scope"
  at the top of the PRD. Phase boundaries are not stopping points.
- Local Node is 20 and lacks `node:sqlite`; run the migration and connector
  suites with `npx -y node@22 <repo>/node_modules/vitest/vitest.mjs run`.
- After locale changes run `node scripts/generate-pseudo-locales.cjs` and
  `node scripts/validate-translations.cjs`, then the server suites under
  `src/test/unit/i18n` and `src/test/unit/app/themeContract.test.ts`.
- Upload error copy keys must live under `importExport.migration.errors.*`
  (enforced by `migrationUploadErrors.test.ts`).
- The migration UI must receive failure codes from the API, not parse error
  messages: production builds replace thrown server error text.

## C01 as built (2026-12-10)

**Operator decision, mid-run:** the run stops after C01 until the AMP streaming
card (`feature/migration-import-background-conversion`) is merged into main,
because C02 onward edits files that card moves. Nothing under `server/`,
`packages/jobs/` or `ee/temporal-workflows/` was touched by this commit.

- `packages/migration-sources` is the new package: `src/framework.ts` (field
  descriptors, feed descriptors, sink contract with ordered bounded parts,
  checkpoints, context, redacting logger, the eleven pull failure codes),
  `src/transport.ts`, `src/http.ts`, `src/sinks/`, `src/mspmanager/`.
- **Source-type vocabulary.** The registry keys off a plain string and validates
  it against `listConnectors()` from `@alga-psa/migration-connectors`, not
  against `@alga-psa/jobs/lib/migrations/sourceTypes` as this scratchpad first
  suggested: importing the job package would make the job runner a dependency of
  the puller package, which FR7 forbids. The rule FR1 actually states — never a
  puller without a connector — is enforced the same way, and
  `tests/packageBoundary.test.ts` keeps the graph honest (no `@alga-psa/jobs`,
  `@alga-psa/db`, `@alga-psa/storage`, `knex`, `pg-boss`, `next/`, `@/`).
- **The transport is shared on purpose.** `resolvePullAddress` /
  `resolvePullTarget` wrap `isPublicAddress` from `@alga-psa/core` (the
  classifier, not a fourth copy of the ranges) and carry the
  allow-private-addresses and `CONNECT`-proxy policy, so the SQL client in C05
  plugs into the same decision. `openProxyTunnel` is already here for FR34e; the
  deployment settings that populate the policy are C05's.
- **Parts and the checkpoint.** A writer buffers batches and flushes a part at
  `PULL_PART_BYTES` (64 MiB); only a *flushed* part moves the checkpoint, since
  a position past buffered records would lose them to a restart. The storage
  implementation of the same sink contract (F003's second half) is C03's
  `pullStorageSink.ts`, as the plan schedules it; C01 ships the contract, the
  directory sink for the CLI and a parts-in-memory sink the tests and the job
  package can both reuse.
- **`since` and referential closure.** The ticket feed is filtered with an OData
  `$filter` on `CreatedDate`/`UpdatedDate`; the comment feeds are filtered
  against the set of ticket ids actually pulled, never their own dates. A pull
  resumed after the ticket feed was already stored rebuilds that set with a
  `$select=TicketId` pass, because the sink cannot be read back.
- **Counting.** `check` asks for `$top=1&$count=true` and falls back to the
  `/$count` endpoint; a feed that cannot be counted is reported unreadable
  rather than failing the check, and 401/403 still fail immediately.
- **CLI.** `alga-migrate pull <source> <out-dir> [--since] [--exclude-board]`
  runs any registered puller; `mspmanager pull` is an alias. The connection is
  read from `ALGA_PULL_<FIELD>` (the old `MSPMANAGER_<FIELD>` names still work)
  and prompted for only on a TTY — without one, missing fields are reported by
  the puller's own descriptors instead of "no terminal is attached".
  `--page-size` is gone: a pull asks for the largest documented page (30).
- `packages/migration-cli/src/mspmanagerPull.ts` and its test are deleted; the
  pull they held now lives in the puller package and runs in both hosts.
- Commands: `cd packages/migration-sources && npx -y node@22
  ../../node_modules/vitest/vitest.mjs run` (19 tests) and the same in
  `packages/migration-cli` (4 tests); `npx tsc --noEmit` clean in both.
- `node_modules/@alga-psa/migration-sources` was symlinked by hand rather than
  running a workspace install, so `package-lock.json` has no entry for the new
  package yet; the next install (or C02's) will add it.

## Resuming after the streaming card merged (2026-12-11)

`origin/main` now carries the AMP streaming card (PR #4732), so the hold is
over. The merge was clean, and the review findings against C01 were closed
first, in their own commit:

- `package-lock.json` now has the package (`npm install --package-lock-only`);
  `npm ci --dry-run` passes, which it did not before. The package's `undici`
  moved from `^6.21.1` to the repository's `>=7.30.1 <8` pin, so the worker
  bundle cannot end up with two undici majors.
- **Resume bug (real, dormant).** A pull resumed *inside* `TicketsView` rebuilt
  `selectedTickets` only when it was null, so a resumed ticket pass left the set
  holding just its own tail and the comment feeds silently dropped the comments
  of every ticket stored before the interruption. The set now tracks whether it
  is complete and is rebuilt with the `$select=TicketId` pass when it is not;
  `mspManagerPuller.test.ts` covers it (it was dormant only because the CLI's
  checkpoint store always loads null).
- The directory sink removes a feed file it never finished, so a failed CLI pull
  no longer leaves an unparseable JSON envelope that reads as a *broken* feed
  rather than a missing one. `--base-url` is a flag again, and
  `--allow-private-addresses` replaces the local-mock flow the outbound policy
  had taken away; `cli.md` states the HTTPS-only/public-only rule.
- **The outbound policy moved onto `PullContext`.** It was a puller-construction
  dependency, which would have frozen a deployment setting at module import.
  C05's settings are read per attempt and travel with the context.

## C02 as built (2026-12-11)

- **One migration**, `20261211090000_add_migration_source_pull.cjs`:
  `migration_source_connections` (tenant in the PK, distributed, tenant FK, no
  RLS), four `migration_jobs` columns, and `migration_pull_runners` for FR34.
  The runner table is deliberately *not* tenant-scoped or distributed — one
  deployment's egress is the same for every tenant — and is never joined to a
  distributed table, which is what Citus refuses. `migration-lint` is clean.
- **Where the connection code lives.** `pullConnections.ts` is in
  `@alga-psa/jobs`, not the server tree, because the pull job reads the
  credential on every attempt and runs in the Temporal worker. The server's
  `sourceConnections.ts` adds the permission checks and the CRUD the browser
  drives. `@alga-psa/jobs` gained `@alga-psa/migration-sources` as a dependency
  — that direction is fine; FR7 only forbids the reverse.
- **`requiredUnless` meant the wrong thing.** It was satisfied by *any* named
  alternative, so `{ username }` with no password validated and then failed at
  authentication time with "neither an API key nor a user name and password".
  It now requires *every* named field, which is what "an API key, or a user name
  and password" means.
- **Failure-code copy landed here rather than in C04.** `migrationUploadErrors`
  .test.ts asserts copy for every code in every locale, so the eleven pull
  failures and ten new request errors are translated in all nine packs now;
  C04 adds only the `pull.*` screen strings. `pullFailureCodeParity.test.ts`
  keeps the two lists (puller package, job package) from drifting — they cannot
  import each other, because one carries an HTTP client and the other is read by
  the browser.
- **T006/T007 are stubbed-knex unit tests, not DB integration tests.** No
  database is provisioned for this card, and the modules already have that kind
  of test (`migrationJobCreationRoute.test.ts`, `migrationPrepareHandler.test
  .ts`); the routes, the validation and the writes exercised are the real ones.
  Recorded here because the plan asked for integration tests. The same applies
  to T010–T014 in C03.

## C03 as built (2026-12-11)

- **No stale-takeover window on the pulling phase.** `migration_prepare` claims
  `converting` only when the stamp is older than five minutes. A pull cannot:
  a Temporal retry starts seconds after the attempt that died, and *that retry
  is how a pull resumes*, so a takeover window would turn every resume into a
  silent no-op. The claim is the row's state (`connecting` for the check,
  `pulling` for the copy), the runner guarantees one live attempt per job, and
  the heartbeat still stamps `updated_at` so an abandoned pull is visible.
  Written up in the handler so the difference from prepare is not read as an
  oversight.
- **CSV assembly is a plain concatenation.** The scratchpad and a comment in
  `serializePullPart` both said later parts "drop their header" — but the
  serializer never writes one after part 1. `DropFirstLine` therefore deleted a
  *data row* from every part after the first; `pullPartAssembly.test.ts` caught
  it on the first run. Nothing may be dropped on the way back, because a data
  row that happened to equal the header would go with it.
- **The JSON envelope is stripped in bytes, not text.** The assembler holds
  back the last 32 bytes of each part so the closing `] }` never reaches the
  output. Decoding that tail as UTF-8 would mangle a character split across the
  boundary, so the trim scans bytes (a continuation byte is never `]`, `}` or
  whitespace). There is a test with accented text padded to land on it.
- **Progress, checkpoints and idleness.** Progress is written at most every 5 s
  and always when a feed finishes; a *checkpoint* is never throttled, since it
  is what a restart reads. `PULL_IDLE_MS` (15 min with no stored batch) replaces
  a total time limit, as FR25 asks.
- **Cancel is a row change**, which the attempt notices on its heartbeat tick,
  aborts on, and answers by discarding its stored parts. `connecting` and
  `pull_review` have nothing running and nothing stored, so the state change is
  the whole of it.
- **Where the four operator actions live.** `/api/migrations/<jobId>/pull`
  (`recount`, `start`, `cancel`, `retry`), not server actions, because the
  browser must receive a *code*: a production build replaces thrown server
  error text, and the migration UI used to parse those messages. The one read
  path — the saved-connections list — is a server action, like
  `listMigrationJobs`. `start` recounts instead of starting when the options
  have changed since the last count, rather than copying against numbers that
  no longer describe the selection.
- **EE wiring.** Native registration beside `migration_prepare`, in
  `ACTIVITY_RETRYING_JOBS` (a retry is a resume), a 24 h start-to-close with a
  5-minute heartbeat timeout in `generic-job-workflow.ts`, and the puller
  package added to the worker's `package.json`, `tsconfig.json` paths and
  `verify-migration-build.mjs` entries. The server registers the handler for
  Community's pg-boss only; in Enterprise nothing can reach it, because the
  server executes forwarded job names only and this one is not forwarded.
- Commands: `npx -y node@22 node_modules/vitest/vitest.mjs run` in
  `packages/jobs` (assembly 6, sink 6), `server` (`src/test/unit/migrations/`
  109 files, 647 tests) and `ee/temporal-workflows`
  (`migration-apply-forwarding.test.ts`, 10). The four `*.db.test.ts` files in
  the server folder need a Postgres on 5472 and are skipped here, as no runtime
  environment is provisioned for this card.

## C04 as built (2026-12-11)

- **The descriptors travel as data, not as an import.** A client component
  cannot import `@alga-psa/migration-sources` — it carries an HTTP client and
  `undici`, which have no business in a browser bundle. So
  `getMigrationPullCapabilities()` copies each puller's field descriptors, its
  supported options and the live runner addresses to the browser, and
  `MigrationConnectForm` renders whatever it is given. Adding a source still
  changes no browser file (FR1/FR2).
- **Where each thing lives.** The Connect/Upload tabs are in the dialog (the
  tabs appear only for a source with a puller); the *review step* is on the job
  page, not the dialog, because the counts only exist after the job's `check`
  ran — which is the plan's own reason for the pull_review state. Saved
  connections are a card under the job list.
- **`/api/migrations/<jobId>/sources/<fileId>`** is new: pulled parts are
  tenant data but not documents, so the documents download route cannot serve
  them. It authorises by the job (`import_export:read`) and refuses a file id
  the job does not name.
- **Two existing suites needed their mocks widened** (`migrationUploadSource`,
  `migrationI18n`): the dialog now reads capabilities and connections when it
  opens, and a mocked action module without those exports made the effect throw.
- **i18n.** 74 keys under `importExport.migration.pull.*` in all nine packs.
  Three strings came out identical to English by accident and were reworded
  (`{{board}} ({{count}} tickets)` in es/fr/nl/pt, sv `columns.feed`); the
  kilobyte unit `{{kilobytes}} KB` is genuinely identical, so it joined
  `identicalAllowlist.exact` beside `{{size}} GB`, appended rather than
  re-sorted so the glossary diff stays five lines. `audit-all.cjs` reports 0
  untranslated and 0 forbidden for every locale.
- Commands: `src/test/unit/migrations/` (110 files, 661 tests),
  `src/test/unit/settings/` (19 files, 180 tests), `src/test/unit/i18n/` plus
  `themeContract` (17 files, 226 tests), `generate-pseudo-locales.cjs`,
  `validate-translations.cjs`, `tools/i18n/audit-all.cjs`.

## C05 as built (2026-12-11)

**The driver, checked before anything was written on top of it (the plan's
"must be checked first"):** `tedious@19.2.2`, verified in the installed
package, not from memory —

- `options.encrypt: 'strict'` exists and establishes TLS *before* the prelogin
  (`connection.js:1261`), which is what TDS 8.0 means and what Azure-hosted
  SQL Server requires.
- `options.connector` takes a function returning a socket
  (`connection.js:554`), so the address pinning and the `CONNECT` tunnel both
  ride on it and the driver never resolves the host itself.
- `options.readOnlyIntent` exists (`connection.js:732`) and rows arrive as
  `row` events, with row collection off, so nothing accumulates.
- No `gypfile`, no native dependency: it bundles into the worker like any other
  JavaScript.
- **Why 19 and not 20:** tedious 20 declares `engines.node >= 22`. The worker
  image is node:22 and the server image newer, but local development is on
  Node 20 and the test runners there would be on unsupported ground. 19.2.2
  declares `>= 18.17` and has every capability above.

- **`src/sql.ts`** keeps the three promises in one place: read-only intent plus
  `READ UNCOMMITTED`, keyset batching (`readKeysetBatches`, which refuses to
  loop when the key does not advance), and the address decision shared with the
  HTTP client. `pullSqlDriverConfig` is exported separately so the encryption
  choices can be asserted without a server — that is how T022 is tested here.
- **Deployment settings are environment variables**, read per attempt, like
  `STORAGE_DEFAULT_PROVIDER` and `EDITION`:
  `MIGRATION_PULL_ALLOW_PRIVATE_ADDRESSES`, `MIGRATION_PULL_OUTBOUND_ADDRESSES`
  (the manual list, which replaces the lookup), `MIGRATION_PULL_ADDRESS_ECHO_URL`,
  `MIGRATION_PULL_PROXY_URL` and `MIGRATION_PULL_PROXY_USERNAME`. The proxy
  password is a *deployment* secret (`migration_pull_proxy_password`), never a
  setting and never a tenant's.
- **The address helper** is a heartbeat table plus a reporter that both hosts
  start: the Temporal worker in Enterprise (beside the native registration) and
  the server in Community (only when it is not an Enterprise host, where the
  server never executes the pull). A runner with no echo endpoint still
  registers, with no address, and the dialog says it does not know rather than
  showing a guess.
- **ConnectWise statements.** Constants, with only bound parameters varying,
  carrying the four corrections from the proven manual export (`NULLIF(contact,
  0)`, the description from the first problem note by `OUTER APPLY`, UTC
  ISO-8601, the internal-analysis flag). Notes are selected by their *ticket's*
  membership, so a filtered pull stays referentially closed.
  **Open risk, deliberately surfaced rather than hidden:** the physical column
  names come from that export and cannot be confirmed without a real database.
  `check` therefore runs every statement once, for one row, before the review
  step, so a name this schema spells differently is reported as an unreadable
  table while the operator is still choosing options — not half way through a
  copy. The acceptance pull in the plan's operator actions is what confirms them.
- **No SQL Server container.** None is provisioned for this card, so T020–T022
  fake the session *below* the statements: the SQL sent is the shipped constant,
  the keyset loop is the shipped one, and the output is converted by the
  unmodified `connectwise-psa-csv` connector. T025 runs a real `CONNECT` proxy
  in-process — tunnel, 407, 403, dead proxy, and the product refusing a private
  destination before any tunnel is requested. What is left for a container is
  ConnectWise's own column spellings and a TDS handshake, which is the operator
  acceptance pull.
- Commands: `packages/migration-sources` 51 tests, `packages/jobs`
  `pullRunners.test.ts` 10, the server migration/settings/i18n suites 993.

## C06 as built (2026-12-11)

- The client-credentials grant was already in `src/http.ts` from C01; what was
  missing was the test, and it passed first time:
  `tests/oauthClientCredentials.test.ts` proves the token request is the only
  non-GET, that it goes through the same outbound policy (an `http:` token URL
  and a token URL resolving to a private address are both refused before any
  request), that the token is reused across pages and re-fetched before it
  lapses, and that a refused client secret reads as refused credentials rather
  than an unreachable source.
- `docs/reference/amp/adding-a-source.md` is the checklist, with the deployment
  settings table and the HaloPSA sketch. The sketch lists six new files and
  five one-line additions, and names the three things a new source does *not*
  need: a transport, a job state, or a line of browser code.
- Honesty fixes while writing it: the CLI's help and `cli.md` both claimed
  "every request is a read-only GET" and "never connects to a database", which
  stopped being true when ConnectWise arrived. They now distinguish an HTTP
  source from a database source, and say the CLI never connects to an *Alga*
  database.

## What the second review found (2026-12-11)

- **The idle watch was reading the wrong thing, and it would have killed the
  one pull that matters most.** It compared "now" with the last time a feed's
  *received* count grew, and that count only counted records in *flushed*
  parts. A part flushed at 64 MiB, which on the measured request rate is an
  hour or more of ticket pages, so the largest feed of the largest account —
  the 167,000-ticket one — was aborted at minute fifteen and reported as "the
  source system did not answer". Worse, no part had flushed, so no checkpoint
  existed, so **Try again** found nothing resumable and started the same
  fifteen minutes over, forever. Every test used a part size of 1–256 KiB and
  the CLI's directory sink flushes on every write, which is why nothing saw it.
  Three changes: a sink now reports `bufferedRecords` beside `storedRecords`,
  so a record that has arrived is received even before its part is stored and
  the checkpoint still only counts the stored; the watch is bumped by a
  progress report *at all*, not by a growing count, because a batch whose
  records the options filter out (an excluded board's comments) is still the
  source answering; and `PULL_PART_BYTES` is 8 MiB rather than 64, which bounds
  the open part's memory to a batch's worth (NFR1 — it runs in the web process
  in Community) and makes the part boundary the resume granularity FR24 asks
  for. Covered by a handler test that spends three idle periods on pages that
  store nothing and still finishes the job.

- **"Timestamps as UTC ISO-8601" was one word too broad.** The configurations
  statement converted `Purchase_Date` the same way as every `_UTC` column, and
  the connector's `purchase_date` takes `YYYY-MM-DD` or `M/D/YYYY` and nothing
  else — so every pulled asset would have lost its purchase date and collected
  a `CW_INVALID_DATE` warning, while the row counts the test asserted stayed
  right. It is `CONVERT(varchar(10), …, 23)` now, and the fake database applies
  whatever conversion the statement asks for, so the shape is tested rather
  than assumed: the pulled `configurations.csv` is converted by the unmodified
  connector with no `CW_INVALID_*` diagnostic at all.

- **The retry that was meant to resume could not claim the job.** The handler
  recorded the failure — state `failed` — and *then* rethrew it so the runner
  would retry; the retry arrived seconds later, found `failed` outside the
  claimable states, and returned having done nothing. Four declared attempts,
  a `ACTIVITY_RETRYING_JOBS` entry and three comments all described a resume
  that could not happen; only a killed worker (which never reaches the failure
  write) actually resumed. `failPull` now records whether the failure is one
  another attempt could survive, and a job failed that way is claimable, as
  `migration_prepare`'s has always been. A refused credential stays put: only
  the operator's Try again moves that one. The claim also rewrites the progress
  it took over, so the address and finish time the failure left do not come
  back on the next write.
- **Cancelling a resumed pull left a checkpoint pointing at deleted parts.**
  The cancel branch rebuilt the row from the progress the *attempt* had started
  with, so the checkpoint survived while every part was removed — and Try again
  then resumed into feeds whose objects were gone, skipping them as completed
  and leaving `migration_prepare` an incomplete set. It now writes over the row
  as it stands, clears the checkpoint with the parts, and keeps the counts the
  operator was watching.
- **Nothing reclaimed an abandoned pull.** `reclaimAbandonedPreparations`
  covered `converting` and `inspecting` only, and the pull deliberately has no
  stale takeover, so a dead runner left the row `pulling` and the job page
  polling "Copying records…" forever — the very spinner that sweep exists to
  prevent. `connecting` and `pulling` are swept now on their own window
  (`PULL_ABANDONED_MS`, thirty heartbeats) with `source_pull_failed`, whose copy
  already says "try again: it continues from where it left off" — and the
  checkpoint and parts are left alone so it does. A deferred pull now stamps
  the row as each delivery passes through, so one waiting hours for another
  tenant job is never mistaken for an abandoned one.
- **The Connect flow opened under an Upload title.** Only the English
  `defaultValue` had been changed to "Start a migration", and
  `importExport.migration.upload.title` exists in all ten packs, so every
  language showed "Upload migration package" over a dialog whose default tab
  connects to a source — and the new default was dead code. There is a
  `pull.dialogTitle` key now, in all nine languages and both pseudo-locales,
  used when the chosen source has a puller; a source without one still says
  upload, because that is all it does. The test's Dialog double renders the
  title, which is why nothing had caught it.

## What the third review found (2026-12-11)

- **The saved-connection table was invisible to `tenantDb`.** Every read and
  write went through `requireTenantTableScope`, which throws for any table
  absent from `tenantTableMetadata.ts`, so the Connect tab rendered (its
  capabilities come from the puller registry, not the database) and then failed
  on the first request: no pull could ever run. All sixty-odd new unit tests
  missed it because each one mocks `@alga-psa/db` wholesale, and that mock
  answers `table()` for any name. The table is now declared in the registry, in
  `TENANT_TABLE_MANIFEST` (free placement — its only restrictive FK is the
  tenant one), in the Temporal deletion literal and in the generated FK
  snapshot, and `migrationPullTenantTables.test.ts` builds the query through
  the *real* registry so no future table can repeat it. The golden order is 650
  — and two suites count it, not one: `packages/db`'s golden test counts the
  shared manifest (650), while `ee/temporal-workflows`' counts the enterprise
  manifest, which prepends `service_principals` (651). Registering a tenant
  table has to move both numbers.
  The per-connection secrets have no tenant-deletion path of their own, which
  is the established pattern for every per-row tenant secret in the repo
  (compare `ee/server/src/lib/integrations/unifi/credentials/credentialStore.ts`):
  `tenant_secrets` goes with the tenant, and an explicit removal deletes its own.
- **`nx affected -t typecheck` was red.** The three deployment-setting readers
  declared `NodeJS.ProcessEnv`, which this repo augments to require `NODE_ENV`,
  so the eight literals in `pullRunners.test.ts` were TS2345s. They only look
  keys up, so the parameter is a read-only string lookup now
  (`PullDeploymentSettings`), which `process.env` still satisfies.
- **Two pulls started close together deadlocked each other for ever.**
  `startPull` sets a row to `pulling` before any attempt exists, and the
  one-pull-per-tenant guard read that state, so two rows that both reached
  `pulling` first each deferred on the other — and `deferPull`'s own
  `updated_at` stamp kept `reclaimAbandonedPreparations` off both. Both jobs
  sat on "Copying records…" with only Cancel to get out. The guard reads a
  claim marker (`pull_progress.claimedAt`) that only a live attempt writes, with
  the heartbeat stamp as its liveness proof; a waiting row holds none and a dead
  runner's goes stale. `AMP_PULL_ALREADY_RUNNING` stays unused: its copy
  promises the job will start when the other finishes, which is what the
  deferral now actually does.
- **A pulled job that failed *after* the pull lost its diagnostics.**
  `isPullStage` was true for any failed or cancelled job with a pull record, and
  `completePull` always leaves one — so a job whose *conversion* failed, or one
  cancelled at the apply queue, rendered the pull panel instead of the
  preparation-failure panel, hiding the only explanation of what went wrong, and
  its Try again re-downloaded every feed from part one. The pull's own `phase`
  decides now, as `isMigrationPullStage` beside the rest of the state-to-UI
  mapping, and `retryPull` refuses a pull that already finished.
- **A failed pull's parts were never swept.** `source_file_ids` is written only
  on success, so a pull that failed held its parts in
  `pull_progress.storedParts` alone — invisible to `cleanupMigrationSources`
  (which selects on `source_file_ids`) and to `cleanupOrphanedMigrationUploads`
  (which walks upload sessions a pull never opens). The source sweep reads both
  lists now under the same retention policy and empties both, clearing only the
  object list and not the record the job page reads.
- **The idle timeout never reported `source_pull_stalled`.** It aborts the same
  signal a cancel aborts, so both shipped pullers answered with "The pull was
  cancelled" — or `source_unreachable` with a request in flight — and FR25's
  code and copy were unreachable for any real source while the stored message
  blamed the operator. The watch records that the abort was its own and names
  the outcome itself, retryable so Try again resumes.
- **`down()` deleted customer rows.** It removed every job with
  `source_origin = 'pull'`, destroying import history nobody asked it to, and
  would have aborted half-way: `migration_identity_mappings.migration_job_id`
  declares no `ON DELETE`, so an applied pulled job raises a violation after
  both tables are already dropped. The rollback is schema-only, guarded by a
  suite that reads the migration as source.

## What the fourth review found (2026-12-11)

The unrecoverable-import defect it opened with — a preflight that blocked a
whole import on one location without an address — is not this branch's: it lives
in `MigrationPlanner.blockRecords` on main and is fixed by PR #4742, which this
branch does not touch. That PR was still open at the time of writing, so this
branch carries the merge of `origin/main` at `0076db178c` and not #4742; merge
main again once it lands.

- **A killed pull lost the parts it had stored.** The checkpoint was written on
  every flush, but the list of part objects only at completion or failure — so a
  worker killed mid-pull left a row saying "resume `TicketsView` at part five"
  with no record of parts one to four. The retry stored part five onward, and
  the hand-off named only what that attempt held: the import read a feed with
  four parts missing and nothing downstream could tell. The two are one fact
  now. The sink reports its series to the handler *before* the puller is told a
  part flushed, every progress write carries `storedParts`, and a checkpoint is
  only ever persisted in the same `UPDATE` as the objects it points past. Three
  consequences fell out of that:
  - `failPull` no longer writes the series at all. It used to restate it from
    whatever the attempt held, so a failure *before* the sink existed (a removed
    connection, a refused address) replaced a full list with an empty one.
  - Every write an attempt makes is guarded on its own `attemptId`, not just on
    the state, so a stalled attempt that wakes up late inside a row a newer one
    owns writes nothing instead of overwriting the newer checkpoint and parts.
  - Before the hand-off, `missingStoredParts` checks that every feed the pull
    reports stored has its whole part series named. A hole fails the job with
    `source_pull_incomplete` (a twelfth pull failure code), discards the parts
    and restarts from the check, because an incomplete series cannot be resumed
    from — the hole is in what is already stored.
- **An object stored just before a crash was unreachable.** Part names are
  deterministic per feed and part, but not unique per job, so an unrecorded
  object could not be told from another job's. Each part now carries
  `{ migrationJobId, migrationPullPart }` in its file-store metadata; an attempt
  sweeps its own unrecorded objects before it writes anything, and the retention
  sweep reads the same metadata, so a pull killed between the object and the row
  leaves nothing permanent behind.
- **Pull parts left through the document path.** The sink deleted an object with
  `StorageService.deleteFile`, which publishes `DOCUMENT_DELETED` — a workflow
  trigger and a search-index removal for a file no document ever referred to,
  on every cancel, supersede and sweep. All three paths (and the abandoned
  upload sweep, which had its own copy) now call
  `deleteMigrationSourceObject`: provider plus file store, one function, no
  event.
- **The retention sweep left the checkpoint behind.** It emptied `storedParts`
  and kept the position, which is a claim to hold objects it had just deleted;
  Try again then resumed into feeds whose bytes were gone and imported a
  fraction of the account without saying so. Both are cleared in one update, and
  `pullResumeIsIntact` makes a resume conditional on the checkpoint *and* its
  parts — a checkpoint alone starts from the check. `storedFeedPartGaps` does
  the same job for a finished copy: a job whose file list is short of a feed's
  series is pulled again rather than converted again, and its `source_file_ids`
  is dropped with the claim.
- **The job detail cost a query per source file.** `migrationJobSourceFiles`
  called `StorageService.getFileMetadata` in a loop, up to sixty-four times, on
  a detail the job page polls every three seconds — for a list only a pulled job
  shows. One `whereIn` over `external_files`, and only for `source_origin =
  'pull'`, so an uploaded job's poll costs exactly what it did before pulls
  existed.
- Smaller: the check's stored `feeds[].message` is scrubbed before it is written
  (FR18); the saved-connections table renders the descriptors' own labels and
  choice labels instead of field names (`baseUrl`, `trustServerCertificate`);
  the dead `revealed` state is gone from `MigrationConnectForm`; and the
  worker/server settings drift is documented where the settings are read and in
  `docs/reference/amp/adding-a-source.md` — the worker's `MIGRATION_PULL_*`
  values are the ones a pull obeys, the server's are what the dialog describes,
  so both deployments must carry the same ones.

### Evidence for the crash boundaries (2026-12-11)

`migrationPullCrashResume.db.test.ts` runs the real handler against the slot's
PostgreSQL (a migrated database of its own) and the real local storage
provider — no stubbed knex, which is why three rounds of green unit tests
missed the defect above. It kills an attempt at four boundaries (after the
object is stored and before the row update, after the row update, between
feeds, inside `completePull`), runs a second attempt, and compares the
assembled feed files byte for byte with an uninterrupted pull, including a CSV
feed with exactly one header. It also covers a resumed attempt that fails
before the sink opens, two overlapping attempts, cancel and sweep publishing no
document event, and sweep-then-Try-again restarting from the check.

Still unproven by any automated test, as before: the real SQL Server TDS 8.0
handshake and ConnectWise's physical column names. Those need the operator's
acceptance pull.

## What the fifth review found (2026-12-11)

- **A SQL teardown could hang a pull instead of failing it.** `session.close()`
  waited for an `end` event, and `close()` is called from a `finally` — which is
  the failure path, and exactly where the driver has already ended the
  connection: a reset socket emits `end` before anything asks it to close, and
  `tedious`'s `close()` on a connection in its final state does nothing at all.
  The wait never ended, so the pull stopped instead of failing and the real
  cause was never recorded anywhere. `closePullSqlConnection` resolves at once
  for a connection that has already ended, listens for `error` as well as
  `end`, survives a driver that throws on close, and otherwise gives the
  teardown a bounded wait before letting go — so the error the `finally` is
  unwinding reaches the operator.
- **A finished pull offered a Try again that nothing would do.** The pull record
  on the job page decided what to show from the *job's* state, so a job whose
  pull succeeded and whose conversion then failed printed the conversion's
  failure sentence a second time (the preparation panel already had it) under a
  Try again that `retryPull` refuses: copying every record again is not the
  answer to a package that would not convert. The pull's own phase decides now.
  The one exception is a finished copy whose part series the row can no longer
  name — nothing is left to convert, so that one says so in its own failure
  code's words and keeps Try again, which is the case `retryPull` already
  allowed and nothing could reach.
- **The review step could refuse a selection nothing could narrow.** A feed
  whose selection is not knowable before the pull was compared at what the
  source holds *and* labelled "selected", so an MSP Manager account with more
  comments than `rowsPerEntity` was refused at every date — the number never
  moved — while the advice said to choose a later date or leave boards out, and
  MSP Manager has no boards at all. A breach now records where its number came
  from and which of the step's options can reduce it: an upper bound warns and
  lets the copy start (the conversion limit is enforced where the real number
  finally exists), a count the source made still refuses, and the advice names
  the control that will work — or says plainly that these records always come
  across in full and the import cannot be started.
- **The extensibility claim was false.** `adding-a-source.md` promised "no
  change to the dialog" and "each item is a new file or one line in a
  registry", but the dialog's source menu was a hard-coded array, and a new
  source also needs the prepare handler's file validator, the conversion
  worker's connector name and `SOURCE_DISPLAY_NAMES`. The source names moved
  into one `MIGRATION_SOURCE_PICKER` list (which the saved-connections table
  reads too, so a source is called the same thing in both places), and the
  checklist and the HaloPSA sketch now name all nine one-line entries. What is
  still true — no new transport, no new job state, no new form, no schema
  change — is stated as itself.
- **F049's table was two columns short**, and a pulled job claimed it was
  uploaded. The saved-connections list now names the source and who saved the
  connection (by name, with a user since deleted shown as such), and a job that
  pulls says *Started* rather than *Uploaded*, with the conversion wait talking
  about copied records rather than uploaded files.
- Smaller, from the same review: the ConnectWise check no longer counts an
  unreadable board list towards "can read none of the tables" (five unreadable
  tables plus the board list used to trip that); a resumed feed that finds no
  rows left no longer flushes an empty tail part; `cli.md` no longer claims
  every request is a `GET` when the OAuth grant posts to a token endpoint; the
  crash-resume suite imports the type the package actually exports
  (`MigrationPuller`); and `tests.json` describes T020–T022 as the unit
  coverage they are, with the TDS handshake and ConnectWise's physical column
  names left to the operator's acceptance pull where they already were.

## What the sixth review found (2026-12-11)

- **The certificate opt-in did nothing in the mode the form offers first.**
  `tedious` reads `trustServerCertificate` only where it negotiates encryption
  after the prelogin; a `strict` connection is TLS *before* it, established by
  the driver's own `wrapWithTls`, whose `tls.connect` call passes no
  `rejectUnauthorized` — so Node verified and the toggle was inert. Read in the
  installed 19.2.2 and in 20.4.4: both the same, so there was no version to
  upgrade to, and `cryptoCredentialsDetails` is handed to
  `tls.createSecureContext`, which has no verification flag to set. A
  `patches/` entry was no good either: production images install with
  `--omit=dev`, so `postinstall-patches.cjs` skips, and the worker would have
  run the unpatched driver. The consequence was the worst kind: an on-prem SQL
  Server's self-signed certificate — the default, and the whole reason the
  toggle exists — failed with `source_tls_failed`, whose copy advises the very
  thing the operator had already done, while the job printed "this connection
  accepts a certificate the source cannot prove is its own". So the handshake is
  ours now: `installStrictTrustOverride` gives the connection instance its own
  `wrapWithTls` with the driver's options (ALPN `tds/8.0`, the empty-fragment
  workaround, the server name rules) plus `rejectUnauthorized: false`, over the
  socket the address policy pinned. A driver with no method to replace is
  *refused* rather than connected, so strict plus the opt-in either waives
  verification or says it could not — the job's warning cannot be a false
  statement again. A case pins that the method still exists in the installed
  driver, which is where an upgrade will be caught.
- **Part objects a row stopped naming outlived both sweeps.** Two paths empty
  the row's lists while the bytes survive: a cancel that lands before the
  attempt has a sink to discard (a credential removed under it, an address
  refused) wrote `storedParts: []` over an earlier attempt's parts, and a Try
  again that could not trust its resume drops the parts and schedules a
  *check* — which returned before the attempt's own metadata sweep ran. The
  retention sweep selected on the two lists, so neither was reachable: tens to
  hundreds of megabytes per abandoned pull, kept past retention. Three closes,
  in the order they act: the cancel branch removes the job's part objects by
  their file-store metadata when it has no sink; the orphan sweep now runs in
  both phases, so a Try again reclaims the bytes immediately rather than in
  thirty days; and the retention sweep considers any row that pulled
  (`pull_progress is not null`) and adds a pull abandoned at `pull_review` to
  the window a failure already gets — never `connecting` or `pulling`, where an
  attempt is live.

## What the seventh review found (2026-12-11)

- **The saved-connections card told a legitimate reader they had no
  permission, on every load.** Listing connections needs
  `import_export:manage` (the credentials' half of the feature), but the
  Imports & exports settings tab is gated on product, edition and tier only —
  so a Dispatcher, who holds `import_export:read` and has had a working
  read-only page since that permission was split, opened the page and got a
  destructive red alert reading "You do not have permission to import or export
  data." The refused listing set an error, and the card's own "nothing saved,
  so render nothing" guard asks for *no error*, so the error brought the empty
  card back on screen with the alert inside it. The refusal is now caught like
  its already-guarded sibling `getMigrationPullCapabilities`, and an unanswered
  listing is simply nothing to show. The reason deliberately is not inspected:
  a production build replaces a thrown server-action message with a digest, so
  the one case that matters most — the refusal in the hosted product — is
  exactly the case message-matching cannot see. Anything else that could fail
  this read is the tenant database, which the jobs list directly above reports
  for itself; the two actions the operator starts here still report their own
  failures. That also retires the borrowed `errors.loadJobs` key, whose "Failed
  to load saved connections." default could never render and whose translated
  text said "Failed to load migration jobs." The case renders the card for both
  shapes of refusal, the thrown message and the masked digest, and fails on the
  old code for both.

## What the browser found (2026-12-11)

- **A pull summary moved the operator's since date back a day.** The review
  step's control is a date input, so `since` is stored as `YYYY-MM-DD` — the
  rows in this card's database are `2025-01-01` and `2026-12-11`. The summary
  read it back through `formatMigrationTimestamp`, and `new Date('2025-01-01')`
  is UTC midnight: every browser behind UTC named the day before, so a pull the
  review step had just set to January 1 2025 reported itself as "12/31/2024,
  7:00:00 PM" in New York. The same page contradicted itself, and the date it
  showed was the one thing an operator would check a scoped pull against.
  `formatMigrationSince` now splits the two shapes the option can have: a
  calendar date is read back in UTC — the zone it was written in — and shown as
  a date with no time of day, while a timestamp (which only the CLI can supply)
  keeps the localized timestamp it deserves. The tests move the zone with
  `vi.stubEnv('TZ', …)` and pin the rendered string on both sides of UTC, so a
  formatter that reintroduces the shift fails in New York *and* Tokyo rather
  than passing on a UTC build machine.

## What is left for a person (unchanged from the plan)

- Deploy the rebuilt worker image (it now carries `tedious`) and set the new
  deployment settings; confirm the worker's storage settings per the 2026-12-10
  incident.
- Apply `pull-egress-proxy/` in the cluster configuration repository and create
  its Vault secret, if fixed egress addresses are wanted on hosted production.
- Run acceptance pulls against a real MSP Manager account and a real
  ConnectWise database, allowlisting the addresses the Connect tab shows, and
  compare row counts with the proven manual export. That run is also what
  confirms the ConnectWise physical column names (see C05 above).
