# PRD — Pulling migration sources from the source system

- Slug: `2026-12-10-migration-source-pull`
- Status: Ready for implementation — decisions of 2026-12-10 recorded; no open questions
- Builds on: `ee/docs/plans/2026-12-08-migration-import-background-conversion/`

## Implementation scope — read first

**Implement every commit group, C01 through C06, in order, in one run.** The
three phases describe the order things become useful; they are not checkpoints.
Finishing phase 1 is not a stopping point, and neither is finishing any single
group. Do not stop to ask whether to continue to the next group or phase.

- Work one commit group at a time, in order. A group is done when its features
  are implemented, its tests in `tests.json` exist and pass, and `implemented`
  is set to `true` for each of them. Then start the next group.
- One commit per group, six commits in total, as the Commit Groups table lists.
- Stop only for a blocker listed under "Cannot be done by the implementer", or
  for a defect in this plan that makes a requirement impossible as written. In
  that case record it in `SCRATCHPAD.md`, finish everything that does not
  depend on it, and report what is left.
- Record discoveries, decisions and commands in `SCRATCHPAD.md` as you go.

**Cannot be done by the implementer** — build everything up to these, then
leave them for a person:

- Running a pull against a real MSP Manager account or a real ConnectWise
  database. Use the fakes and the SQL Server container described in the tests.
- Deploying anything: the worker image, the egress proxy
  (`pull-egress-proxy/` in the cluster configuration repository, prepared but
  not applied), deployment settings, Vault secrets.
- Streaming conversion and raised row limits (C08 and C09 of the
  background-conversion plan). Do not implement them here; FR26 is how this
  plan lives with their absence.

**Must be checked before the code that depends on it** (C05): that the chosen
SQL Server driver version supports TDS 8.0 strict encryption, streams rows,
accepts a pre-connected socket (needed for the proxy, FR34e), and bundles into
the worker build. If any of these fails, pick another driver and record why; do
not drop the requirement.

## Summary

Today a migration starts with files: the operator exports data from the old
system by hand and uploads it. This plan adds a second way to start a job — the
operator saves a connection to the source system and Alga downloads the data
itself — built as a framework, not as a feature of one vendor.

A pull produces **the same files an operator would have uploaded** and stores
them as the job's source files. Everything after that point (conversion,
validation, staging, preflight, apply) is the existing path.

Three sources define the scope:

| Source | Transport | Status in this plan |
| --- | --- | --- |
| N-able MSP Manager | HTTPS, OData v4, paged | Built (phase 1); pull code already exists in the CLI and has now run against a real account |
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
  text beyond 32,767 characters. In one real account 146 replies and 91 ticket
  descriptions were longer than that.
- **Tooling the operator may not have.** The OData route needs a licensed
  desktop Excel or Power BI. The browser versions cannot do it.
- **Database exports need expertise.** A ConnectWise export took a SQL client, a
  driver that speaks TDS 8.0 strict encryption, an allowlisted source IP, six
  hand-written queries, and several corrections: a reporting view that was too
  slow to export and truncated mid-row, a contact id of `0` standing in for
  "none", a description column that concatenated every note.
- **Exports need trimming by hand.** That same export had to be re-cut without
  monitoring-generated tickets, which took it from 280 MB to 57 MB.
- **A pull already exists, out of reach.** `alga-migrate mspmanager pull`
  downloads exactly the right feeds, but only from a developer's terminal.

Each of these is a fact about the *source system* that the product already
knows — which feeds, which columns, which queries — and currently asks the
operator to rediscover.

## Goals

1. An operator can start a migration from a saved connection to a supported
   source, with no file handling.
2. Before anything is copied, the operator sees what the source holds and can
   narrow it: records since a date, and boards to leave out.
3. A pulled job is indistinguishable from an uploaded one after the pull: same
   stored source files, same conversion, same diagnostics, same retention.
4. The same connection can be pulled again later to bring across what is new.
5. Adding a source is additive: one puller module and one registry entry. No
   change to the dialog, the job, the state machine or the API.
6. The operator is told, in the dialog, exactly where their credentials are
   kept, for how long, and how to remove them. Credentials never appear in a job
   row, a job payload, a log line or a diagnostic, and are never sent anywhere
   but the source the operator named.
7. A pull can only read. For SQL sources that means a fixed list of `SELECT`
   statements; for HTTP sources, `GET` (plus the token request OAuth requires).
8. A pull has no size ceiling of its own. It is resumable at batch granularity
   and bounded only by what the rest of the pipeline can take, which the review
   step reports before the pull starts.
9. In EE a pull never runs in the web server process.
10. File upload stays, as the fallback and for sources without a puller.

## Non-goals

- Ongoing synchronisation. A pull is a copy started by an operator. Scheduled
  sync is a different product.
- Writing anything to the source system.
- A HaloPSA connector or puller. Phase 3 only verifies the framework does not
  stand in its way.
- A ConnectWise REST puller. ConnectWise is pulled over SQL.
- Fixing conversion at scale. Streaming conversion and raised row limits are
  groups C08 and C09 of the background-conversion plan and are a prerequisite
  for pulls above today's limits (see Dependencies).
- Attachments, time entries, billing records, or any entity the existing
  connectors do not already convert.
- A generic "connect to any database" source. SQL pulls run a source's fixed
  statements only.

## Users and Primary Flows

**Operator (MSP admin or Nine Minds onboarding), `import_export:manage`.**

*First pull*

1. Settings → Migrations → New migration. Choose a source. For a source with a
   puller the dialog offers two tabs: **Connect** (default) and **Upload files**.
2. Enter the connection and a name for it. The form is generated from the
   puller's descriptor. A notice above the submit button states that the
   credentials will be saved to this tenant's secret store, encrypted, until the
   connection is removed, and that they are used only to read from the source.
3. Submit. The job appears in state `connecting`.
4. The job moves to `pull_review`. The job page shows a row count per feed and
   the pull options: a **since** date and, where the source has them, a list of
   boards with their ticket counts and a checkbox each. Counts update when the
   options change. If the selection is larger than conversion can currently
   take, the page says so and by how much, and **Start pull** is disabled until
   it is narrowed.
5. **Start pull.** The job moves to `pulling` and shows per-feed progress.
6. When the pull finishes the job continues into `converting` exactly as an
   upload would. The pulled files are listed as the job's sources and can be
   downloaded.

*Pull again (delta)*

7. From a saved connection, **Pull again** creates a new job with the same
   source account key. The since date defaults to the start of the previous
   pull. Records already imported are skipped by the existing import ledger.

*Managing connections*

8. Settings → Migrations lists saved connections: name, source, the non-secret
   summary, who saved it, when it was last used. **Remove** deletes the
   connection and its credentials; it is refused while a pull is using it.

**Developer adding a source.** Writes a puller, registers it, adds its strings.
Does not touch the dialog or the job.

## UX / UI Notes

- The connection form renders from field descriptors: `text`, `secret`, `host`,
  `port`, `select`, `toggle`, with a label key, a help key and a required flag.
  Secret fields are never echoed back, never prefilled, and never stored in
  browser state beyond the submit.
- **Credential notice**, always visible on the Connect tab, not behind a
  tooltip: where the credentials are stored (the tenant secret store), that they
  are encrypted at rest and readable only by the migration job, that they are
  kept until the connection is removed, and where to remove it. The wording
  must not say "hashed": a hash cannot be used to log in to the source, so the
  credentials are stored encrypted and recoverable.
- **What you need** block per source: the permission the account needs, and for
  SQL sources the addresses the database must accept connections from right
  now (FR34a), shown so they can be copied into an allowlist, with a note that
  they can change after a redeployment.
- The job page gains a pull section: a table of feeds with count at source,
  count selected, records received, and state. It stays after the pull as the
  record of what was copied, with which options, and when.
- A failed pull names its cause and offers **Try again**, which reuses the saved
  connection.
- Every interactive element has a kebab-case `id`; every string goes through
  `t()` under `importExport.migration.pull.*` and `…errors.*`.

## Requirements

### Functional Requirements

**Framework**

- FR1. A puller registry keyed by migration source type. A source type may have
  a connector without a puller (upload only), never a puller without a
  connector.
- FR2. A puller declares: its source type, its connection fields, its feeds
  (name and the file name each is stored under), the pull options it supports,
  and two operations — `check` and `pull`.
- FR3. `check(connection, options)` authenticates and returns, per feed,
  whether it is reachable, how many records it holds in total and how many the
  options select; and for each option that needs choices (boards), the choices
  with their record counts. It downloads no records.
- FR4. `pull(connection, options, sink, context)` streams each feed into the
  sink in batches. No feed is held whole in memory.
- FR5. The files a pull yields, once its parts are assembled (FR22), are exactly
  the files the source's connector reads from an upload: same names, same shape.
  A pulled set converts through the unmodified connector.
- FR6. The context gives a puller: a progress callback, a checkpoint store
  (FR21), an abort signal, and a logger that redacts fields marked secret.
- FR7. The puller package runs in the Temporal worker and in the CLI. It has no
  dependency on the server tree, the database, or a job runner.

**Pull options**

- FR8. Two options are defined by the framework; a puller supports either, both
  or neither: `since` (a date) and `excludeBoards` (a set of board ids).
- FR9. `since` selects tickets created or updated on or after the date, and the
  comments of those tickets. Organisations, locations, contacts and assets are
  always pulled complete: they are small, and a ticket must not arrive without
  its client or requester.
- FR10. `excludeBoards` leaves out tickets on the chosen boards and their
  comments.
- FR11. A filtered pull is referentially closed: every pulled row's required
  parent is pulled too. For SQL this is a join in the statement. For a source
  that can only filter each feed independently, the puller fetches the missing
  parents by id after the filtered feeds.
- FR12. The options a pull ran with are stored on the job and shown on the job
  page.

**Connections and credentials**

- FR13. A saved connection is a tenant-scoped record: id, source type, name, a
  non-secret summary (host, port, database, base URL, account name, encryption
  mode), who created it, when it was last used.
- FR14. Secret fields are written to the tenant secret provider under a key
  derived from the connection id, and nowhere else. They are encrypted at rest
  by the provider. They are not hashed, because the job must read them back to
  authenticate.
- FR15. A job references a connection by id. The job row and the job payload
  carry ids only. Each attempt, including a Temporal retry and a later
  **Try again**, reads the secret afresh from the provider.
- FR16. Removing a connection deletes its record and its secret. Removal is
  refused while a job using it is `connecting` or `pulling`.
- FR17. A job whose connection has been removed fails with a specific code
  rather than a generic authentication error.
- FR18. Secret values never appear in: any database row, Temporal workflow input
  or history, logs, diagnostics, the inspection report, or an error message. A
  source error that echoes a credential is scrubbed before it is stored.
- FR19. Listing, using and removing connections requires `import_export:manage`.

**Job**

- FR20. `POST /api/migrations/jobs` accepts either `fileIds` (today), or a
  `connection` (new fields, saved as part of the request) or `connectionId`
  (an existing one) for a source type that has a puller. Never files and a
  connection together.
- FR21. A `migration_pull` job, scheduled through `IJobRunner` (Temporal in EE,
  pg-boss in CE), claims the migration job and runs in two phases. Phase one
  runs `check` and stops in `pull_review`. Phase two, scheduled when the
  operator starts the pull, runs `pull`. The puller records a checkpoint after
  each stored batch (feed, part number, and the position to continue from: a
  paging offset or link for HTTP, the last key for SQL).
- FR22. A feed is stored as an ordered series of part files of bounded size, one
  object per batch group, so that no single object approaches the storage file
  limit and a retry never rewrites what is already stored. `migration_prepare`
  assembles a feed's parts into the single file the connector expects while
  streaming them to local disk.
- FR23. In EE the `migration_pull` handler executes natively in the Temporal
  worker. It is never one of the job types the worker forwards to the web
  server for execution, and the web server registers no handler that could run
  it.
- FR24. A pull is resumable at batch granularity. After a worker restart or a
  Temporal retry it continues from the last checkpoint; nothing already stored
  is downloaded again.
- FR25. A pull has no total time limit. It fails only when no batch has been
  stored for a configured idle period, when a single request or query exceeds
  its own time limit after bounded retries, or when it is cancelled. The
  Temporal activity heartbeats with the checkpoint.
- FR26. `pull_review` compares the selected counts with what the pipeline can
  currently convert (AMP row limits per entity and per package). Above a limit,
  the pull cannot be started and the page states the limit, the selected count
  and that narrowing the options will bring it under.
- FR27. Pull progress (per feed: at source, selected, received, state) is
  written to the job row at a throttled interval and read by the job page's
  existing polling.
- FR28. A pull can be cancelled from the job page in `connecting`, `pull_review`
  or `pulling`. Cancellation aborts the in-flight request or query, removes the
  parts already stored, and leaves the job `cancelled`.
- FR29. When the pull completes, the stored parts are recorded as the job's
  sources, the state becomes `uploaded`, and `migration_prepare` is scheduled —
  the same hand-off the upload path makes.
- FR30. **Pull again** on a saved connection creates a job with the same source
  account key and a `since` default of the previous pull's start time.

**Network**

- FR31. HTTP pulls go through the shared outbound URL policy: HTTPS only,
  public addresses only, connection pinned to the validated address, redirects
  refused once credentials are attached.
- FR32. SQL pulls resolve the host and refuse private, loopback, link-local and
  metadata addresses, pinning the connection to the validated address.
- FR33. A deployment setting permits private addresses for pulls. It is off by
  default, intended for self-hosted installs whose source system is on the same
  network, and never enabled on hosted production. When it is on, the Connect
  tab says that private addresses are allowed on this installation.
- FR34. **Outbound address helper.** Every process that can run a pull (the
  Temporal worker pods in EE, the server in CE) looks up its own public
  outbound address at start and periodically, and records it with a heartbeat.
  The lookup asks an address-echo endpoint named by a deployment setting.
- FR34a. The Connect tab shows, for SQL sources, the addresses of the pull
  runners alive right now as "allow connections from these addresses". It is
  the runners' addresses, never the web server's: in EE they are different
  machines.
- FR34b. The addresses are current, not promised. The tab says so: after a
  redeployment or a node change a pull may leave from a new address.
- FR34c. A pull records the address it connected from on the job. A refused or
  timed-out connection reports it: the failure names the address the attempt
  came from, so the operator can allow it and use **Try again**, which resumes
  from the checkpoint (FR24).
- FR34d. A deployment setting can list the addresses by hand. When set it
  replaces the lookup, for installs with a fixed egress or no route to an echo
  endpoint.
- FR34e. **Optional outbound proxy.** A deployment setting names an HTTP
  `CONNECT` proxy (URL, username, password from the deployment's secrets, never
  from the operator). When set, every pull connection — HTTPS requests and SQL
  connections alike — is opened through it: HTTP through the client's proxy
  support, SQL by opening a `CONNECT` tunnel and handing the socket to the
  driver, with TLS negotiated inside the tunnel. The address checks in FR31 and
  FR32 still run in the product before the tunnel is requested; the proxy's own
  refusal of private destinations is a second check, not a replacement.
- FR34f. A proxy failure is distinguishable from a source failure: proxy
  authentication refused, proxy unreachable and destination refused by the
  proxy each map to their own failure code and are never reported to the
  operator as wrong source credentials.
- FR35. SQL pulls require TLS. The connection chooses the encryption mode and
  may opt into trusting an unverified certificate; that choice is recorded in
  the summary and shown as a warning on the job.

**MSP Manager puller (phase 1)**

- FR36. The existing pull code moves from the CLI package into the puller
  package: eight feeds, `GET` only, paging followed to a short page, API key or
  Basic. Connection fields: API key, or username and password.
- FR37. `check` uses OData `$count` per feed, with the option filter applied.
- FR38. Supports `since` through an OData `$filter` on the ticket feed's dates,
  and closes references per FR11. Does not support `excludeBoards`.
- FR39. 401 and 403 map to distinct failures: credentials refused, and the
  **Read data via Public API** permission missing.
- FR40. 429 and 503 are retried with the server's `Retry-After`, bounded.

**ConnectWise PSA puller (phase 2)**

- FR41. Connection fields — every input a SQL Server login needs, so nothing has
  to be worked out by trial: host, port, database, username, password,
  encryption mode (strict TDS 8.0, or mandatory), and trust server certificate.
- FR42. The puller speaks TDS 8.0 strict encryption as well as negotiated
  encryption; cloud-hosted instances require strict.
- FR43. Six fixed `SELECT` statements produce the six files the ConnectWise
  connector reads. They read base tables, not reporting views, and carry the
  corrections already learned: `NULLIF(contact, 0)`, the ticket description
  taken from the first problem note, timestamps emitted as UTC ISO-8601, the
  internal flag from the internal-analysis column.
- FR44. Statements are constants. The only variable parts are bound parameters:
  the keyset position, the since date and the excluded board ids. No operator
  input is ever concatenated into a statement.
- FR45. Large tables are read in keyset batches ordered by primary key
  (`WHERE id > @last ORDER BY id`, bounded batch size), which is what makes the
  pull resumable and keeps each query short.
- FR46. Supports `since` and `excludeBoards`, both applied to tickets in the
  statement and carried to notes by a join. `check` returns the boards with
  their ticket counts.
- FR47. The session requests read-only intent, uses `READ UNCOMMITTED` so a long
  export does not block the source's own users, and runs nothing but the fixed
  statements.
- FR48. `check` counts each base table and verifies the login can read every
  table the statements touch, reporting the missing ones by name.

**CLI**

- FR49. `alga-migrate pull <source> <out-dir>` runs any registered puller into a
  directory, with `--since` and `--exclude-board`. `alga-migrate mspmanager
  pull` remains as an alias.

**Extensibility (phase 3)**

- FR50. The HTTP transport supports the OAuth 2.0 client-credentials grant
  (token endpoint, client id, client secret, scope) alongside API key and
  Basic, with the token request held to the same outbound policy.
- FR51. A documented checklist for adding a source, verified against a HaloPSA
  design sketch: every item is a new file or a registry line.

### Non-functional Requirements

- NFR1. A pull holds one batch in memory, not a feed. Memory use is flat in the
  size of the source.
- NFR2. In EE no part of a pull runs in the web process: the web server saves
  the connection, creates the job row and schedules the job, and never opens a
  connection to the source (FR23).
- NFR3. CE has no Temporal; pg-boss executes jobs inside the server process, so
  a CE pull shares the web server's event loop. The only protection there is
  the shape of the work: streamed, I/O-bound, no synchronous step longer than a
  few milliseconds, no feed held in memory. This is a weaker guarantee than
  EE's separate process and is stated as such. Any CPU-heavy step a puller
  needs (none is planned) must run in a worker thread.
- NFR4. A pull is polite to the source: one feed at a time, short bounded
  queries, rate-limit responses honoured, no retry storm.
- NFR5. Concurrent pulls per tenant are capped at one; a second waits.

## Data / API / Integrations

**New table** `migration_source_connections` (tenant in the primary key;
distributed by tenant): `connection_id`, `source_type`, `name`, `summary` jsonb,
`created_by`, `created_at`, `last_used_at`.

**Job row** (`migration_jobs`, new columns):

- `source_origin` text, `'upload' | 'pull'`, default `'upload'`.
- `source_connection_id` uuid, null for uploads.
- `pull_options` jsonb — `{ since, excludeBoards }` as run.
- `pull_progress` jsonb — per feed: at source, selected, received, state, parts;
  the checkpoint; started and finished times.

**State machine.** Three new states before `uploaded`: `connecting`,
`pull_review`, `pulling`. `connecting` and `pulling` are transient for polling;
`pull_review` waits for the operator.

**Failure codes** (added to the existing migration failure vocabulary):
`source_auth_failed`, `source_permission_missing`, `source_unreachable`,
`source_address_refused`, `source_tls_failed`, `source_feed_missing`,
`source_connection_removed`, `source_pull_stalled`, `source_pull_failed`,
`pull_proxy_unavailable`, `pull_proxy_refused`.

**Package layout.** A new `packages/migration-sources`:

```
src/framework.ts        puller contract, registry, options, sink, checkpoint and context types
src/http.ts             paged GET client on the outbound URL policy; auth: key, basic, oauth-cc
src/sql.ts              streaming, keyset-batched, read-only SQL Server client with address pinning
src/mspmanager/         moved from packages/migration-cli
src/connectwise/        statements.ts, index.ts
```

`packages/migration-connectors` stays pure: no network, no credentials. The
puller package depends on it only for feed names, so the two cannot drift.

**New dependency.** A SQL Server driver in the worker image (`tedious`, directly
or through `mssql`). To verify before committing to it: TDS 8.0 strict support
in the chosen version, streaming row events, and that it bundles into the
worker's build.

**Secrets.** Tenant secret provider, key `migration_source_connection_<id>`,
value a JSON object of the secret fields.

## Dependencies

- **Conversion at scale.** Conversion today refuses more than 500,000 rows in
  one entity and fails outright on very large inputs because the content hash
  is built as one string. One real source held over 540,000 ticket comments. A
  pull of that size completes; its conversion does not. Groups C08 (streaming
  conversion) and C09 (raised row limits) of the background-conversion plan
  remove that bound. Until they ship, FR26 keeps the operator from starting a
  pull that cannot be converted, and the since and board options are the way
  under the limit.
- **Converter fixes in PR #4724** (references to skipped rows, oversized text,
  NUL characters). Without them real pulled data is rejected by the validator.

## Security / Permissions

- Saving, using and removing connections, and creating pull jobs, require
  `import_export:manage`, as upload does.
- The connection target is operator-supplied, which makes a pull a
  server-side-request primitive. FR31–FR33 are the control.
- A saved credential is a standing risk that the earlier draft avoided by
  deleting it after the pull. It is accepted here because re-pulls are a real
  flow, and bounded by: storage only in the secret provider, no read path to
  the browser, an explicit notice at the point of entry, and a remove action.
  The source-side account should be read-only and can be revoked there at any
  time; the dialog says so.
- SQL statements are constants with bound parameters (FR44). The database name
  is a connection property, not interpolated.
- Pulled files are tenant data at the same sensitivity as uploaded sources and
  follow the same storage, access and retention rules.

## Observability

- One structured log line per pull phase (check, each feed's start and finish,
  completion) with tenant, migration job id, source type, feed, counts and
  duration. Never the connection.
- The job row's `pull_progress` is the operator-facing record.

## Rollout / Migration

- One schema migration adds the table and the job columns; existing rows read
  as `upload`. Citus: the new table is distributed by tenant; the job columns
  are plain `ADD COLUMN`.
- A source without a puller shows no Connect tab, so phases ship without a flag.
- **Outbound addresses on hosted production.** Checked 2026-12-10: worker pods
  have no node selector and no egress gateway; each pod's outbound traffic
  leaves through the public address of the node it runs on. Nine nodes showed
  nine addresses in four unrelated blocks, so there is no range to publish.
  Pinning workers and an egress gateway were considered and not chosen. The
  helper in FR34 shows the addresses in use at the moment instead; a pull
  interrupted by a redeployment fails with the new address named and resumes
  once that address is allowed.
- **Fixed addresses on hosted production, when wanted.** An egress proxy
  pinned to two nodes is prepared in the cluster configuration repository
  (`pull-egress-proxy/`, with its own README) and not applied. Once it is
  deployed, hosted production sets the proxy (FR34e) and lists the two nodes'
  addresses in the manual override (FR34d); the dialog then shows two addresses
  that survive worker redeployments. The product must work with and without
  the proxy configured.
- The worker needs the tenant secret provider (already configured) and outbound
  TCP to customer-chosen ports for SQL. Deployment configuration is part of
  each phase's acceptance: the storage-provider gap found on the first
  production conversion is the precedent.

## Commit Groups

| Group | Contents |
| --- | --- |
| C01 | `packages/migration-sources`: framework, registry, options, sink with parts, checkpoints, HTTP client on the outbound policy; MSP Manager puller moved from the CLI with `since`; CLI `pull <source>` |
| C02 | Connections table and secret handling; job columns, the three states, failure codes; job creation from a connection; remove-connection rules |
| C03 | `migration_pull` job: native worker execution, check → review → pull, parts to storage, checkpoint resume, idle timeout, cancel, limit comparison; part assembly in `migration_prepare` |
| C04 | Connect tab from descriptors with the credential notice; review step with options and counts; job page pull section; saved connections list and Pull again; strings in all locales |
| C05 | SQL transport with keyset batching, address pinning and TLS modes; private-address setting; outbound address helper; optional outbound proxy for HTTP and SQL; ConnectWise statements and puller with `since` and `excludeBoards`; worker image dependency |
| C06 | OAuth client-credentials auth in the HTTP client; "adding a source" documentation; HaloPSA design sketch |

Phase 1 is C01–C04, phase 2 is C05, phase 3 is C06.

## Decisions

- **A pull produces upload-shaped files, stored before conversion.** Retries
  and re-conversion never touch the source again, the evidence is retained, and
  there is one conversion path to keep correct.
- **Pull is its own job, not a step inside `migration_prepare`.** Different
  failure modes, different time scale, different retry rules, and prepare stays
  restartable from stored sources.
- **In EE the pull runs natively in the Temporal worker, never forwarded to the
  web server.** The outage that started this work was heavy migration work
  inside a web request; a forwarded job would put it back there by another
  door. CE runs it in-process because it has nowhere else, with the limits in
  NFR3.
- **The connection check runs in the job, not from a browser-triggered test.**
  It always runs from the same network position as the pull.
- **Connections are saved (2026-12-10).** Temporal retries and Try again need
  the credential after the first attempt, and Pull again needs it days later.
  The dialog states where it is stored and how to remove it.
- **Encrypted, not hashed (2026-12-10).** The job must present the credential
  to the source, so it has to be recoverable.
- **ConnectWise over SQL only (2026-12-10).** It is the route proven end to
  end. The form asks for every login input up front.
- **Filtering in phase 1 (2026-12-10):** since date for every puller that can,
  board exclusion where the source has boards, chosen in a review step that
  shows counts.
- **Private addresses: built now, off by default (2026-12-10).**
- **Show the current outbound addresses, do not fix them (2026-12-10).** The
  operator allowlists what the helper shows. A deployment during a pull can move
  the worker to another address; that is accepted, because the failure names
  the address and the pull resumes from its checkpoint.
- **An optional outbound proxy, not a required one (2026-12-10).** It is how a
  hosted deployment gets fixed addresses without pinning the worker; installs
  without one fall back to the address helper.
- **No total size or time limit on a pull (2026-12-10).** Resumable batches and
  an idle timeout replace a cap; the pipeline's conversion limits are reported
  at review.

## Open Questions

None. The address-echo endpoint used on hosted production is a deployment
choice made in C05, not a design question.

## Acceptance Criteria (Definition of Done)

- An operator with a real MSP Manager account saves a connection, reviews the
  counts, starts the pull and reaches preflight without handling a file.
- The same for a ConnectWise PSA database with boards excluded and a since
  date, producing files whose row counts match the same selection run by hand.
- **Pull again** a day later brings across only what is new, and nothing is
  duplicated.
- For both sources, the pulled file set converts through the unmodified
  connector.
- Killing the worker mid-feed and letting the job retry completes the pull
  without re-downloading stored batches.
- In EE, a pull in progress produces no source traffic and no pull log lines
  from a web pod, and the web pods' event-loop delay is unaffected by it.
- No secret is found by searching the database, the Temporal history, the
  worker log and the stored diagnostics after a successful and a failed pull.
- Removing a connection removes its secret, and is refused during a pull.
- A connection whose host resolves to a private address is refused before any
  connection is attempted, unless the deployment setting allows it.
- The Connect tab for a SQL source lists the worker pods' current outbound
  addresses, and a pull refused by the source's firewall fails with the address
  it came from and resumes after that address is allowed.
- A selection above the conversion limits cannot be started, and narrowing it
  enables the pull.
- With the outbound proxy configured, an HTTPS pull and a SQL pull both reach
  the source through it and the source sees the proxy's address; with it unset,
  both connect directly.
- The HaloPSA sketch in the "adding a source" document lists only new files and
  registry lines.
