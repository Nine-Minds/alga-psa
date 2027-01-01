# Adding a migration source

A source system becomes importable in two halves, and they are deliberately
separate:

| Half | Package | What it may do |
| --- | --- | --- |
| **Connector** | `packages/migration-connectors` | Files in, AMP package out. Pure: no network, no credentials, no database |
| **Puller** | `packages/migration-sources` | Talks to the source and produces exactly the files the connector reads. Credentials, network, nothing else |

A source may have a connector without a puller — the operator exports by hand
and uploads the files — but never a puller without a connector, because a pull
that produces files nothing can convert is worse than no pull.
`registerPuller` enforces that.

The point of the split, and of this document, is that a source is **data to
everything that is not the source itself**. The pull framework, the job, its
states, the API routes, the dialog's forms and the schema do not change: the
puller's own descriptors drive the connection form, the review step and the job
page. What a new source does need is a handful of one-line entries in existing
files — the registry, the source-type list, the dialog's source list, the
file-set validator — and the checklist below names every one of them. The
HaloPSA example at the end lists them again for a concrete source; count them
before promising anyone a source is free.

## The checklist

1. **Connector first.** Follow [connectors.md](connectors.md#writing-a-new-connector).
   Until a directory of files converts, there is nothing for a pull to produce.
   *New files only:* `packages/migration-connectors/src/<source>/`, plus one
   export line in that package's `index.ts`, plus the source type in
   `packages/jobs/src/lib/migrations/sourceTypes.ts`.
2. **Declare the puller.** A new directory
   `packages/migration-sources/src/<source>/` exporting a `MigrationPuller`:
   - `sourceType` — the connector's own name, so the two cannot drift.
   - `fields` — the connection form, as descriptors
     (`text`, `secret`, `host`, `port`, `select`, `toggle`). Every field needs
     a `labelKey`; a `secret` field is never echoed back to the browser.
     `requiredUnless` expresses "an API key, *or* a user name and password".
   - `feeds` — one per file the connector reads, with the connector's own file
     name and its format (`odata-json` or `csv`, with `columns` for CSV).
   - `options` — whether the source can apply `since`, `excludeBoards` and
     `excludeRecordTypes`. An option declared `false` is *refused* when asked
     for, never ignored.
   - `recordTypes` — the types an operator may leave out, from
     `recordTypeSelection.ts`. Each feed names its `recordType`. Skip an excluded
     feed in `check` and `pull`, without requesting it.
   - `needsOutboundAddresses` — true when the source sits behind a firewall and
     the operator has to allow the runner's address.
   - `check` — authenticate and count, downloading no records.
   - `pull` — stream each feed into the sink in batches.
3. **Use the transport, do not write one.**
   - HTTP: `PullHttpClient` (`src/http.ts`). `GET` only, HTTPS only, public
     addresses only, the connection pinned to the validated address, redirects
     refused because the request carries a credential, paging links held to the
     service root, 429/503 retried per `Retry-After` within a bound. Auth is an
     API key header, HTTP Basic, or the OAuth 2.0 client-credentials grant.
   - SQL Server: `openPullSqlSession` and `readKeysetBatches` (`src/sql.ts`).
     Read-only intent, `READ UNCOMMITTED`, constant statements with bound
     parameters, keyset batches by primary key, TLS required.
   - Either way the installation's outbound policy — private addresses, the
     optional `CONNECT` proxy — arrives on the `PullContext`, not as a
     constructor argument, so an administrator's change reaches the next pull.
4. **Keep a filtered pull referentially closed.** `since` selects tickets *and
   the comments of those tickets* — never comments by their own date, which
   would reference tickets that are not in the files. For SQL that is a join;
   for an API that can only filter each feed, fetch the parents by id
   afterwards. `excludeBoards` works the same way.
5. **Checkpoint only what is stored.** A `PullFeedWriter.write` returns
   `flushedPart`; save a checkpoint only when it is non-null. A position past
   records that are merely buffered loses them to a restart.
6. **Register the puller.** One line in
   `packages/migration-sources/src/index.ts`:
   ```ts
   registerPuller(haloPsaPuller);
   ```
   The Connect tab, the review step, the job page and the API then read the new
   source from the registry as data (`getMigrationPullCapabilities`): no form,
   no state and no route changes with it.
7. **Put it where the operator can pick it.** One entry in
   `MIGRATION_SOURCE_PICKER`
   (`server/src/components/settings/migrations/migrationUi.ts`) with the name
   the source goes by. That list is both the dialog's source menu and what the
   saved-connections table calls the source; a source that is not in it cannot
   be chosen, whatever the registry says.
8. **Tell conversion which files are which.** A pull hands its parts to
   `migration_prepare`, which validates the assembled file set per source:
   - `packages/jobs/src/lib/handlers/migrationPrepareHandler.ts` — the
     `validate` choice for the new source type;
   - `packages/jobs/src/lib/migrations/conversionWorker.ts` — the `connector`
     name in the `ConversionTask` union;
   - `packages/migration-connectors/worker/conversionWorker.mjs` — the connector
     the conversion thread runs. An unknown name throws, and the compiler does
     not see this file;
   - `server/src/lib/migrations/migrationJobCreation.ts` —
     `SOURCE_DISPLAY_NAMES` (the compiler asks for this one), plus
     `validateFileSet` and the `sourceExport` account-key rule if the source
     can also be uploaded by hand.

   Then tell the import what kind of source it is:
   - `isExternalPsaSource` in `packages/jobs/src/lib/migrations/sourceTypes.ts`,
     by the manifest's `source_system`. A PSA left out of it publishes its prices
     on apply, loses the attachment warning and skips the vendor permission check;
   - `SOURCE_SYSTEM_LABELS` in
     `packages/jobs/src/lib/migrations/apply/carriedHistory.ts` and
     `KNOWN_IMPORT_SOURCE_LABELS` in
     `packages/assets/src/lib/assetImportSourceDisplay.ts` — the product name
     shown beside imported comments and assets.
9. **Add the strings.** `importExport.migration.pull.fields.<source>.*` for the
   field labels and help, and
   `importExport.migration.pull.connect.permission.<sourceType>` for the "what
   you need" line, in **every** locale under `server/public/locales/*/msp/settings.json`.
   Every source with a puller also has an upload tab, so it needs its
   instructions, omissions and account-key copy, and an entry in
   `SOURCE_UPLOAD` in `MigrationJobsHome.tsx`. New diagnostic codes go in
   `migrationConversionMessages.ts`, and upload codes in `migrationUi.ts`. Then
   `node scripts/generate-pseudo-locales.cjs`,
   `node scripts/validate-translations.cjs` and
   `node tools/i18n/audit-all.cjs`.
10. **Test it.** The suites in `packages/migration-sources/tests` are the
    pattern: a fake transport (`tests/fakeSource.ts`) or a fake SQL session, a
    `since` case that proves closure, and — the one that matters most — the
    pulled output converting through the **unmodified** connector to known row
    counts.
11. **Document it.** A row in [connectors.md](connectors.md#built-in-producers)
    for the connector, and the source's name in the `pull` table in
    [cli.md](cli.md#pull).

What you do **not** touch: the connection form, `MigrationPullPanel`, the
review step, `migrationPullHandler`, the pull API routes, the job states, the
failure codes, the schema — and no transport, because the HTTP and SQL clients
in `packages/migration-sources/src` are the only two a source may use.

## Deployment settings a pull reads

These belong to the installation, not to a tenant, and are read by the pull
runner (the Temporal worker in Enterprise, the server in Community) on every
attempt. All of them are off by default.

| Setting | Meaning |
| --- | --- |
| `MIGRATION_PULL_ALLOW_PRIVATE_ADDRESSES` | Permit a private, loopback or link-local destination. For a self-hosted install whose source is on the same network; never on hosted production |
| `MIGRATION_PULL_ADDRESS_ECHO_URL` | An endpoint outside the deployment that answers with the caller's address, so a runner can learn the address its pulls leave from |
| `MIGRATION_PULL_OUTBOUND_ADDRESSES` | A comma-separated list that replaces the lookup, for a fixed egress or no route to an echo endpoint |
| `MIGRATION_PULL_PROXY_URL` | An HTTP `CONNECT` proxy every pull connection is opened through |
| `MIGRATION_PULL_PROXY_USERNAME` | Its user name; the password is the deployment secret `migration_pull_proxy_password`, never a setting and never a tenant's |

A proxy failure has its own vocabulary — `pull_proxy_unavailable`,
`pull_proxy_refused` — and is never reported to the operator as wrong source
credentials.

In Enterprise, set every one of these on **both** the Temporal worker and the
web server deployments. The worker's values are the ones a pull obeys, because
it is the process that opens the connection; the server reads the same
variables only to tell the operator what this installation allows — the private
address rule and the address list the Connect tab shows. Values that drift
leave the dialog describing a rule the pull does not follow. In Community both
are the same process, so there is nothing to keep in step.

## Worked example: HaloPSA

HaloPSA is implemented this way: an HTTPS REST API with the OAuth 2.0
client-credentials grant, paged lists, and boards (it calls them teams). It
follows the published API documentation and has not been run against a real
account.

**New files**

```
packages/migration-connectors/src/halopsa/feeds.ts     files, columns, open API questions
packages/migration-connectors/src/halopsa/index.ts     the connector
packages/migration-connectors/src/halopsa/README.md    its file and column contract
packages/migration-connectors/fixtures/halopsa/        anonymized files
packages/migration-connectors/tests/halopsa.test.ts    conformance, from fixtures
packages/migration-sources/src/halopsa/feeds.ts        feeds and request pace
packages/migration-sources/src/halopsa/index.ts        the puller
packages/migration-sources/tests/haloPsaPuller.test.ts the pull, against a fake
packages/jobs/src/lib/migrations/haloPsaUpload.ts      its file validator
server/src/test/integration/haloPsaMigrationImport.integration.test.ts  the import, on a database
```

**Lines in existing files**

```
packages/migration-connectors/src/framework.ts, index.ts     listConnectors, exports
packages/migration-connectors/worker/conversionWorker.mjs    the connector for the thread
packages/migration-connectors/src/recordTypeSelection.ts     record types, and the file of each
packages/migration-connectors/src/csv/engine.ts              EXPORT_REFERENCE_COLUMNS, its id columns
packages/migration-sources/src/index.ts                      registerPuller(haloPsaPuller)
packages/jobs/src/lib/migrations/sourceTypes.ts              the type, and isExternalPsaSource
packages/jobs/src/lib/migrations/conversionWorker.ts         its connector name
packages/jobs/src/lib/migrations/migrationUploadErrors.ts    its upload codes
packages/jobs/src/lib/handlers/migrationPrepareHandler.ts    its file validator
packages/jobs/src/lib/migrations/MigrationStager.ts          tables that follow an excluded type
packages/jobs/src/lib/migrations/apply/carriedHistory.ts     its product name
packages/assets/src/lib/assetImportSourceDisplay.ts          its product name
server/src/lib/migrations/migrationJobCreation.ts            display name, files, account key
server/src/lib/migrations/migrationPriceAccess.ts            files that need billing:read
server/src/components/settings/migrations/migrationUi.ts     picker entry, upload messages
server/src/components/settings/migrations/MigrationJobsHome.tsx            SOURCE_UPLOAD, uploadRoster
server/src/components/settings/migrations/migrationConversionMessages.ts   diagnostic codes
server/public/locales/*/msp/settings.json                    all of its copy
scripts/lib/citus-runtime-inventory.mjs                      the database test
docs/reference/amp/connectors.md, cli.md                     its documentation
```

What it shows about the puller, beyond the boilerplate:

- **Build the token address from two fields.** Hosted HaloPSA wants the tenant as
  a query parameter on `<authorisation server>/token`.
- **End a list at the count the source reports**, not at a short page, unless the
  page size limit is documented. A list that ends below its count is
  `source_pull_incomplete`.
- **Pace the requests to the documented limit**, and raise `maxAttempts` so a 429
  without `Retry-After` can outlast the window. Both are constructor options.
- **Report progress for records that return nothing.** A ticket without actions
  stores no row, and the idle watch would otherwise end the pull.
- **Write an allowlist of columns.** The API returns portal passwords and the ids
  of other integrations next to the fields the import needs.
- **Apply an option yourself when the API documents no filter for it.** HaloPSA
  describes none for the update date, so the puller compares each ticket.

It needed no new transport, job state or schema, and no browser logic beyond its
entries in the lists above.
