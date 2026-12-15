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
HaloPSA sketch at the end lists them again for a concrete source; count them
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
   - `options` — whether the source can apply `since` and `excludeBoards`. An
     option declared `false` is *refused* when asked for, never ignored.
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
   - `server/src/lib/migrations/migrationJobCreation.ts` —
     `SOURCE_DISPLAY_NAMES` (the compiler asks for this one), plus
     `validateFileSet` and the `sourceExport` account-key rule if the source
     can also be uploaded by hand.
9. **Add the strings.** `importExport.migration.pull.fields.<source>.*` for the
   field labels and help, and
   `importExport.migration.pull.connect.permission.<sourceType>` for the "what
   you need" line, in **every** locale under `server/public/locales/*/msp/settings.json`.
   A source that is also uploaded by hand needs its instructions and omissions
   copy too, and the per-source lines in `MigrationJobsHome`'s upload tab (the
   `accept` list and which instructions to show). Then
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

HaloPSA is *not* implemented. It is the shape the framework was checked
against: an HTTPS REST API with the OAuth 2.0 client-credentials grant, paged
collections, and boards (it calls them teams). Here is every change it would
need.

**New files**

```
packages/migration-connectors/src/halopsa/index.ts     the connector
packages/migration-connectors/src/halopsa/README.md    its file and column contract
packages/migration-connectors/tests/halopsa.test.ts    conformance, from fixtures
packages/migration-sources/src/halopsa/feeds.ts        feed names and file names
packages/migration-sources/src/halopsa/index.ts        the puller
packages/migration-sources/tests/haloPsaPuller.test.ts the pull, against a fake
```

**New lines in existing files** — nine, and no more than one or two each

```
packages/migration-connectors/src/index.ts       export { haloPsaConnector }
packages/jobs/src/lib/migrations/sourceTypes.ts  'halopsa-rest' in the list
packages/migration-sources/src/index.ts          registerPuller(haloPsaPuller)
server/src/components/.../migrationUi.ts         MIGRATION_SOURCE_PICKER entry
server/src/lib/migrations/migrationJobCreation.ts SOURCE_DISPLAY_NAMES entry
packages/jobs/src/lib/handlers/migrationPrepareHandler.ts  its file validator
packages/jobs/src/lib/migrations/conversionWorker.ts       its connector name
server/public/locales/*/msp/settings.json        the field and permission strings
docs/reference/amp/connectors.md, cli.md         one row each
```

**The puller itself**, in outline — the parts that are not boilerplate:

```ts
export const HALOPSA_FIELDS = [
  { name: 'baseUrl', kind: 'text', labelKey: '…halopsa.baseUrl', required: true },
  { name: 'tokenUrl', kind: 'text', labelKey: '…halopsa.tokenUrl', required: true },
  { name: 'clientId', kind: 'text', labelKey: '…halopsa.clientId', required: true },
  { name: 'clientSecret', kind: 'secret', labelKey: '…halopsa.clientSecret', required: true },
] as const;

const client = (connection: ValidatedPullConnection, context: PullContext) => new PullHttpClient({
  baseUrl: String(connection.values.baseUrl),
  // The grant is already in the transport (FR50): nothing new to write.
  auth: {
    kind: 'oauth-cc',
    tokenUrl: String(connection.values.tokenUrl),
    clientId: String(connection.values.clientId),
    clientSecret: String(connection.values.clientSecret),
    scope: 'all:read',
  },
  outbound: context.outbound,
});
```

`check` asks each collection for its first page and reads the `record_count`
HaloPSA returns, plus `/Team` for the board choices. `pull` walks
`?page_no=&page_size=` until a short page, stores each batch through the sink,
and filters the ticket collection with HaloPSA's own `?lastupdatefrom=` for
`since` — then filters actions (its ticket comments) against the ticket ids it
actually stored, which is the closure rule in step 4.

Three things it would **not** need, and this is the whole claim: a new
transport, a new job state, or a line of browser *logic* — the one browser
change is its name in the source list, and the connection form, the review step
and the job page come from the descriptors above.
