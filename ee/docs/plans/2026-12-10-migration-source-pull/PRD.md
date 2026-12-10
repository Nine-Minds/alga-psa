# PRD — Pulling migration sources from the source system

- Slug: `2026-12-10-migration-source-pull`
- Status: Draft — open questions at the end must be settled before implementation starts
- Builds on: `ee/docs/plans/2026-12-08-migration-import-background-conversion/`

## Summary

Today a migration starts with files: the operator exports data from the old
system by hand and uploads it. This plan adds a second way to start a job — the
operator enters a connection to the source system and Alga downloads the data
itself — built as a framework, not as a feature of one vendor.

A pull produces **the same files an operator would have uploaded** and stores
them as the job's source files. Everything after that point (conversion,
validation, staging, preflight, apply) is the existing path, unchanged.

Three sources define the scope:

| Source | Transport | Status in this plan |
| --- | --- | --- |
| N-able MSP Manager | HTTPS, OData v4, paged | Built (phase 1); pull code already exists in the CLI |
| ConnectWise PSA | SQL Server, read-only queries | Built (phase 2) |
| HaloPSA | HTTPS REST, OAuth client credentials | Not built here; the framework must make it an additive change (phase 3 is the proof by checklist) |

## Problem

Getting a correct export out of a source system is the hardest part of an
import, and it is the part the product gives no help with. Evidence from the
first production imports:

- **Missing and wrong tables.** A workbook built with Excel's OData connector
  held four of the seven required feeds, plus the plain `Tickets` table where
  the `TicketsView` view is needed. The operator cannot tell a view from a table
  in the picker, and the product's error named the wrong feeds.
- **Tooling artifacts.** Excel renamed repeated queries `Name (2)`; deleting
  sheets left a thousand blank formatted rows; an Excel cell silently truncates
  text beyond 32,767 characters, which ticket descriptions can exceed.
- **Tooling the operator may not have.** The OData route needs a licensed
  desktop Excel or Power BI. The browser versions cannot do it.
- **Database exports need expertise.** A ConnectWise export took a SQL client, a
  driver that speaks TDS 8.0 strict encryption, an allowlisted source IP, six
  hand-written queries, and several corrections: a reporting view that was too
  slow to export and truncated mid-row, a contact id of `0` standing in for
  "none", a description column that concatenated every note.
- **A pull already exists, out of reach.** `alga-migrate mspmanager pull`
  downloads exactly the right feeds, but only from a developer's terminal, and
  it has never been run against a real account.

Each of these is a fact about the *source system* that the product already
knows — which feeds, which columns, which queries — and currently asks the
operator to rediscover.

## Goals

1. An operator can start a migration by entering a connection to a supported
   source, with no file handling.
2. A pulled job is indistinguishable from an uploaded one after the pull: same
   stored source files, same conversion, same diagnostics, same retention.
3. Adding a source is additive: one puller module and one registry entry. No
   change to the dialog, the job, the state machine or the API.
4. Credentials are held only as long as needed, never appear in the job row, a
   job payload, a log line or a diagnostic, and are never sent anywhere but the
   source the operator named.
5. A pull can only read. For SQL sources that means a fixed list of `SELECT`
   statements; for HTTP sources, `GET` (plus the token request OAuth requires).
6. A pull that fails says why in terms the operator can act on: wrong
   credentials, missing permission, host unreachable, address not allowed,
   certificate refused, feed missing.
7. File upload stays, as the fallback and for sources without a puller.

## Non-goals

- Ongoing synchronisation. A pull is a one-time copy that starts a migration
  job. Scheduled or incremental sync is a different product.
- Writing anything to the source system.
- A HaloPSA connector or puller. Phase 3 only verifies the framework does not
  stand in its way.
- Changing conversion. The known defect where very large exports fail in
  conversion is tracked with the background-conversion plan; this plan depends
  on it for large pulls but does not fix it.
- Attachments, time entries, billing records, or any entity the existing
  connectors do not already convert.
- A generic "connect to any database" source. SQL pulls run a source's fixed
  queries only.

## Users and Primary Flows

**Operator (MSP admin or Nine Minds onboarding), `import_export:manage`.**

1. Settings → Migrations → New migration. Choose a source. For a source with a
   puller the dialog offers two tabs: **Connect** (default) and **Upload files**.
2. Enter the connection. The form is generated from the puller's descriptor:
   for MSP Manager an API key or a username and password; for ConnectWise a
   host, port, database, username and password.
3. Start. The job appears in the list in state `pulling`.
4. The job page shows the pull: first a connection check and a row count per
   feed, then per-feed progress as records arrive.
5. When the pull finishes the job continues into `converting` exactly as an
   upload would. The pulled files are listed as the job's sources and can be
   downloaded.
6. On failure the job page names the cause and offers **Try again**, which asks
   for the credentials again unless the connection was saved (see open
   questions).

**Developer adding a source.** Writes a puller, registers it, adds its strings.
Does not touch the dialog or the job.

## UX / UI Notes

- The connection form renders from field descriptors: `text`, `secret`, `host`,
  `port`, `select`, with a label key, a help key and a required flag. Secret
  fields are never echoed back, never prefilled, and never stored in browser
  state beyond the submit.
- Each source has a short "what you need" block above the form: the permission
  the account needs, and for SQL sources that the database must accept
  connections from Alga's outbound address (shown, so it can be copied into an
  allowlist).
- The job page gains a pull section: a table of feeds with expected count,
  records received, and state (waiting, pulling, done, failed).
- Every interactive element has a kebab-case `id`; every string goes through
  `t()` under `importExport.migration.pull.*` and `…errors.*`.
- The pull section stays visible after the pull, as the record of what was
  copied and when.

## Requirements

### Functional Requirements

**Framework**

- FR1. A puller registry keyed by migration source type. A source type may have
  a connector without a puller (upload only), never a puller without a
  connector.
- FR2. A puller declares: its source type, its connection fields, its feeds
  (name and the file name each is stored under), and two operations — `check`
  and `pull`.
- FR3. `check(connection)` authenticates and returns, per feed, whether it is
  reachable and how many records it holds, without downloading records.
- FR4. `pull(connection, sink, context)` streams each feed into the sink. The
  sink writes to object storage; no feed is held whole in memory.
- FR5. The files a puller writes are exactly the files the source's connector
  reads from an upload: same names, same shape. A pulled set must convert
  through the unmodified connector.
- FR6. The context gives a puller: a progress callback (feed, records so far),
  an abort signal, and a logger that redacts connection fields marked secret.
- FR7. The puller package runs in the Temporal worker and in the CLI. It has no
  dependency on the server tree, the database, or a job runner.

**Job**

- FR8. `POST /api/migrations/jobs` accepts either `fileIds` (today) or a
  `connection` object for a source type that has a puller. Not both.
- FR9. A pull job is created in state `pulling` with `source_origin = 'pull'`
  and a non-secret connection summary (host, port, database, base URL, account
  name) on the job row.
- FR10. Secret connection fields are written to the tenant secret provider
  under a key derived from the migration job id, before the job is scheduled.
  The job payload carries ids only.
- FR11. A `migration_pull` job, scheduled through `IJobRunner` (Temporal in EE,
  pg-boss in CE), claims the job, runs `check`, then `pull`.
- FR12. When the pull completes, the pulled files are recorded as the job's
  `source_file_ids`, the state becomes `uploaded`, and `migration_prepare` is
  scheduled — the same hand-off the upload path makes.
- FR13. Pull progress (per feed: expected, received, state) is written to the
  job row at most once every few seconds and is readable by the job page's
  existing polling.
- FR14. A pull is restartable. Feeds already stored are kept; a retry resumes
  at the first incomplete feed. An incomplete feed's partial file is discarded.
- FR15. A pull can be cancelled from the job page. Cancellation aborts the
  in-flight request or query and leaves the job in `cancelled`.
- FR16. A pull has a total time limit and a per-request/per-query time limit.
  Exceeding either fails the job with a timeout failure code.
- FR17. A pull stops early, as a failure, when a feed exceeds the existing AMP
  row limit for its entity or the storage file size limit, rather than
  downloading data that conversion will refuse.

**Credentials**

- FR18. Secrets are deleted from the secret provider when the pull job reaches
  a terminal state (done, failed without retry, cancelled).
- FR19. A sweep deletes any migration connection secret older than 24 hours
  whose job is not `pulling`, so a crashed job cannot strand a credential.
- FR20. Secret values never appear in: the job row, Temporal workflow input or
  history, logs, diagnostics, the inspection report, or an error message. A
  source error that echoes a credential is scrubbed before it is stored.

**Network**

- FR21. HTTP pulls go through the shared outbound URL policy: HTTPS only,
  public addresses only, connection pinned to the validated address, redirects
  refused once credentials are attached.
- FR22. SQL pulls resolve the host and refuse private, loopback, link-local and
  metadata addresses, pinning the connection to the validated address.
- FR23. A deployment setting permits private addresses for pulls, off by
  default and intended for self-hosted installs whose source system is on the
  same network. Hosted production never enables it.
- FR24. SQL pulls require TLS with certificate validation. A second setting,
  per connection, allows trusting an unverified certificate; it is shown as a
  warning on the job and recorded in the connection summary.

**MSP Manager puller (phase 1)**

- FR25. The existing pull code moves from the CLI package into the puller
  package unchanged in behaviour: eight feeds, `GET` only, paging followed to a
  short page, API key or Basic.
- FR26. `check` uses OData `$count` per feed.
- FR27. 401 and 403 map to distinct failures: credentials refused, and the
  **Read data via Public API** permission missing.
- FR28. 429 and 503 are retried with the server's `Retry-After`, bounded.

**ConnectWise PSA puller (phase 2)**

- FR29. Connection fields: host, port, database, username, password, and the
  trust-certificate option.
- FR30. The puller speaks TDS 8.0 strict encryption as well as the older
  negotiated encryption, since cloud-hosted instances require strict.
- FR31. Six fixed, parameterless `SELECT` statements produce the six files the
  ConnectWise connector reads. They read base tables, not reporting views, and
  carry the corrections already learned: `NULLIF(contact, 0)`, the ticket
  description taken from the first problem note, timestamps emitted as UTC
  ISO-8601, the internal flag from the internal-analysis column.
- FR32. The session is opened read-only where the server supports it
  (`ApplicationIntent=ReadOnly`), sets `READ UNCOMMITTED` so a long export does
  not block the source's own users, and runs nothing but the fixed statements.
- FR33. Rows are streamed from the driver to the sink as CSV; no result set is
  buffered.
- FR34. `check` runs `SELECT COUNT(*)` against each base table and verifies the
  login can read every table the six statements touch, reporting the missing
  ones by name.

**CLI**

- FR35. `alga-migrate pull <source> <out-dir>` runs any registered puller into
  a directory. `alga-migrate mspmanager pull` remains as an alias.

**Extensibility (phase 3)**

- FR36. The HTTP transport supports the OAuth 2.0 client-credentials grant
  (token endpoint, client id, client secret, scope) alongside API key and
  Basic, with the token request held to the same outbound policy.
- FR37. A documented checklist for adding a source, verified against a HaloPSA
  design sketch: every item is a new file or a registry line.

### Non-functional Requirements

- NFR1. A pull holds one feed's in-flight page or row batch in memory, not a
  feed. Memory use is flat in the size of the source.
- NFR2. A pull does not run in the web process in EE. In CE it runs in the
  pg-boss worker; it is I/O-bound and streamed, and must not block the event
  loop for more than a few milliseconds at a time.
- NFR3. A pull is polite to the source: bounded concurrency (one feed at a time
  by default), honour rate-limit responses, no retry storm.
- NFR4. Concurrent pulls per tenant are capped at one; a second is queued or
  refused with a clear message.

## Data / API / Integrations

**Job row** (`migration_jobs`, new columns; tenant already in the key):

- `source_origin` text, `'upload' | 'pull'`, default `'upload'`.
- `source_connection` jsonb — non-secret summary only.
- `pull_progress` jsonb — `{ feeds: [{ feed, expected, received, state }], startedAt, finishedAt }`.

**State machine.** One new state, `pulling`, before `uploaded`. One new terminal
route into `failed` with the pull failure codes below. `pulling` is transient
for polling purposes.

**Failure codes** (added to the existing migration failure vocabulary):
`source_auth_failed`, `source_permission_missing`, `source_unreachable`,
`source_address_refused`, `source_tls_failed`, `source_feed_missing`,
`source_limit_exceeded`, `source_pull_timeout`, `source_pull_failed`.

**Package layout.** A new `packages/migration-sources`:

```
src/framework.ts        puller contract, registry, sink and context types
src/http.ts             paged GET client on the outbound URL policy; auth: key, basic, oauth-cc
src/sql.ts              streaming read-only SQL Server client with address pinning
src/mspmanager/         moved from packages/migration-cli
src/connectwise/        queries.ts, index.ts
```

`packages/migration-connectors` stays pure: no network, no credentials. The
puller package depends on it only for feed names, so the two cannot drift.

**New dependency.** A SQL Server driver in the worker image (`tedious`, directly
or through `mssql`). To verify before committing to it: TDS 8.0 strict support
in the chosen version, streaming row events, and that it bundles into the
worker's build.

**Secrets.** Tenant secret provider, key `migration_source_<migrationJobId>`,
value a JSON object of the secret fields.

## Security / Permissions

- Creating a pull job requires `import_export:manage`, as upload does.
- The connection target is operator-supplied, which makes a pull a
  server-side-request primitive. FR21–FR23 are the control: public addresses
  only, pinned, no redirects with credentials.
- The SQL statements are constants. No operator input is ever part of a
  statement; the database name is passed as a connection property, not
  interpolated.
- Pulled files are tenant data at the same sensitivity as uploaded sources and
  follow the same storage, access and retention rules.
- The outbound address the source must allowlist is shown to the operator. It
  must be stable; see open questions.

## Observability

- One structured log line per pull phase (check, each feed, finish) with tenant,
  migration job id, source type, feed, counts and duration. Never the
  connection.
- The job row's `pull_progress` is the operator-facing record.

## Rollout / Migration

- One schema migration adds the three columns; existing rows default to
  `upload`. Citus: plain `ADD COLUMN` on the distributed table, no backfill.
- Phase 1 ships behind the existing migrations UI with no flag: a source
  without a puller simply shows no Connect tab.
- Before phase 1 is announced, the MSP Manager pull is run once against a real
  account from the CLI. It has never been.
- The worker needs the tenant secret provider (already configured) and outbound
  access to the sources. Deployment configuration is part of each phase's
  acceptance, not an afterthought: the storage-provider gap found on the first
  production conversion is the precedent.

## Commit Groups

| Group | Contents |
| --- | --- |
| C01 | `packages/migration-sources`: framework, registry, sink, context, HTTP client on the outbound policy; MSP Manager puller moved from the CLI; CLI `pull <source>` |
| C02 | Schema columns, `pulling` state, failure codes, job creation with a connection, secret write/delete, sweep |
| C03 | `migration_pull` job: claim, check, pull to storage, progress, resume, cancel, limits, hand-off to `migration_prepare` |
| C04 | Dialog Connect tab from descriptors, job page pull section, strings in all locales |
| C05 | SQL transport with address pinning and TLS options; ConnectWise queries and puller; worker image dependency |
| C06 | OAuth client-credentials auth in the HTTP client; "adding a source" documentation; HaloPSA design sketch |

Phase 1 is C01–C04, phase 2 is C05, phase 3 is C06.

## Decisions

- **A pull produces upload-shaped files, stored before conversion.** Retries
  and re-conversion never touch the source again, the evidence is retained, and
  there is one conversion path to keep correct.
- **Pull is its own job, not a step inside `migration_prepare`.** Different
  failure modes, different time scale, different retry rules, and prepare stays
  restartable from stored sources.
- **The connection check is the first phase of the pull job, not a separate
  "Test connection" button.** One place to run, one place for errors, and the
  check always runs from the same network position as the pull.
- **ConnectWise is pulled over SQL in this plan.** It is the route already
  proven end to end, and the queries exist. A REST puller is an open question.

## Open Questions

1. **Saved connections.** Delete credentials when the pull ends (proposed), or
   let the operator keep a named connection for a later re-pull? Delta imports
   reuse the source account key, so re-pulls are a real flow; saving a
   credential is a larger security surface.
2. **ConnectWise over REST.** Every ConnectWise partner can create API keys;
   direct database access is granted on request for cloud-hosted instances and
   needs an allowlisted address. Is SQL-only acceptable for phase 2, or is REST
   the route most customers will need?
3. **Stable outbound address.** Does production egress leave from addresses
   that can be published for customers to allowlist? If not, SQL pulls of
   cloud-hosted sources cannot work from hosted Alga.
4. **Filtering at the source.** One real import needed monitoring-generated
   tickets left out, which cut the export from 280 MB to 57 MB. Should a pull
   offer source-specific options (date range, boards or queues to skip) in
   phase 1, or is that a later addition to the descriptor?
5. **Private addresses.** Is the deployment setting in FR23 wanted for
   appliance installs now, or should private targets simply be refused until
   someone asks?
6. **Time limit.** MSP Manager allows 30 records per request. What is the
   largest account we expect, and therefore the total limit in FR16?

## Acceptance Criteria (Definition of Done)

- An operator with a real MSP Manager account starts a migration from the
  Connect tab and reaches preflight without handling a file.
- The same for a ConnectWise PSA database, producing the same six files the
  proven manual export produced, with matching row counts.
- For both, the pulled file set converts through the unmodified connector.
- Killing the worker mid-pull and letting the job retry completes the pull
  without re-downloading finished feeds.
- No secret is found by searching the job row, the Temporal history, the worker
  log and the stored diagnostics after a successful and a failed pull.
- A connection whose host resolves to a private address is refused before any
  connection is attempted.
- The HaloPSA sketch in the "adding a source" document lists only new files and
  registry lines.
