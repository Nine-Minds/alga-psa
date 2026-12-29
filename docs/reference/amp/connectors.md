# AMP connectors

A connector converts a source system's export into canonical AMP records and
packages them with the shared builder. Connectors in
`packages/migration-connectors` use the AMP spec, SDK and shared CSV utilities.
They produce package files without access to Alga tenant data.

## The connector contract

Every connector implements `AmpConnector` from
`@alga-psa/migration-connectors`:

```ts
interface AmpConnector {
  descriptor: AmpConnectorDescriptor;
  produce(input: {
    inputDir: string;
    outputPath: string;
    namespace: string;
  }): Promise<{ manifest: AmpManifest; rowCounts: Record<string, number> }>;
}
```

The descriptor is operator-facing and must be honest:

| Field | Meaning |
| --- | --- |
| `name` / `version` | Connector identity, recorded in the manifest |
| `supportedAmpVersions` | AMP format versions the connector emits |
| `sourceSystem` / `sourceSystemVersions` | Source exports the mapping was verified against |
| `entityCoverage` | Entity tables the connector converts, with notes |
| `knownOmissions` | What the source has that the conversion drops |
| `prerequisites` | Access or export steps the operator needs on the source side |

Registered connectors are discoverable through `listConnectors()`.

Connectors build on the shared conversion engine (`runConversion`) rather
than reimplementing parsing: it maps source headers to canonical columns,
captures unmapped columns into bounded `extension_json`, rewrites
source-id references to `package_record_id`s, collects skip/truncation
diagnostics (mirrored into `package_diagnostics`, capped at 500 rows), and
validates the finished package. A connector skips records it cannot use and
includes the source row numbers in its diagnostics. Structural errors, such as
a CSV row with the wrong number of columns, stop the conversion.
`produce` throws if its own output fails validation.

## Conformance

A connector is conformant when the package it produces passes
`validateAmpPackage` cleanly and carries the row counts it claims. Use the
shared helper in tests:

```ts
const report = checkProducerConformance(path, {
  expectedCounts: { organizations: 3, contacts: 12 },
});
expect(report.conformant).toBe(true);
```

Every built-in connector has a fixture-driven conformance test in
`packages/migration-connectors/tests`. New connectors must ship one with
anonymized fixtures.

## Built-in producers

### `alga-csv-adapter` (CSV / XLSX)

The generic spreadsheet converter, driven by a JSON config from the CLI
(`alga-migrate csv <config.json>`) or the `convertSpreadsheetsToAmp` API.
Files may be `.csv` (parsed with papaparse after `@alga-psa/core/csvFile` detects
the encoding — UTF-8, Windows-1252, UTF-16 LE/BE — and the separator; read failures
are typed `csv_empty`, `csv_no_header`, `csv_column_count`, `csv_unclosed_quote` or
`csv_encoding`) or `.xlsx` (first worksheet,
header row first; parsed with exceljs — cells are read as values, formulas
are never evaluated). File paths resolve relative to the config file.

```json
{
  "outputPath": "converted.amp",
  "namespace": "legacy-psa:2026-08",
  "sourceSystem": "legacy-psa",
  "files": [
    {
      "entityType": "organizations",
      "path": "orgs.csv",
      "mapping": { "Company Name": "name", "Account #": "source_record_id" }
    },
    {
      "entityType": "locations",
      "path": "sites.csv",
      "mapping": { "Site": "name", "Company Ref": "organization_package_record_id" }
    }
  ]
}
```

`mapping` maps a file's vendor headers onto canonical columns; unmapped
columns are preserved in `extension_json`. Mapped reference columns carry
*source* ids of the target entity and are rewritten to package ids during
conversion. The adapter records skipped rows and truncations as diagnostics
with source row numbers, validates the finished package, and returns the
validation outcome with per-entity counts — an invalid result is returned,
never silently discarded. See [cli.md](cli.md) for exit codes.

#### CSV format and parse errors

The spreadsheet converter reads UTF-8 with or without a byte-order mark. It
reads UTF-16LE and UTF-16BE with a mark and detects them without a mark when
the leading bytes alternate with NULs. It assumes Windows-1252 when the file fails strict UTF-8 decoding.
`CSV_ENCODING_ASSUMED` identifies the inferred encoding in the conversion
diagnostics. Save as UTF-8 if the imported characters look wrong.

Use commas, semicolons, tabs or pipes to separate AMP columns. Single-column
files are also accepted. Put the column names in the first row and keep the same
number of columns in each data row. Quote values containing the separator and
double any literal quotation mark inside a quoted value. Records with only
separators are skipped, above the header and between data rows, but still count
in row numbers.

| Parse code | Meaning |
| --- | --- |
| `ROW_WIDTH` | The data row has `actual` columns and the header has `expected`. `row` identifies the affected spreadsheet row. |
| `MALFORMED_QUOTES` | The CSV has invalid or unclosed quotations at `row`. |
| `NO_HEADER` | The CSV or first worksheet has no column names. |
| `UNDETECTABLE_DELIMITER` | The CSV uses an unsupported separator. |
| `UNREADABLE_WORKBOOK` | The XLSX workbook cannot be opened. |
| `NO_WORKSHEET` | The XLSX workbook contains no worksheet. |

The spreadsheet inspection API prefixes these codes with `AMP_SPREADSHEET_`
and returns applicable row and column counts as integer parameters. The job
detail shows the corresponding message if background preparation fails.
When all records are skipped, the job detail shows up to five distinct
conversion warnings. Rows are numbered from 1. Blank lines count, and a
quoted value with a line break stays in one row.

### Choosing record types

Choose record types before connecting or uploading an export. You can
change the selection during pull review and update the counts.
**Tickets and time entries only** keeps tickets, comments and time entries
along with organizations, locations and contacts. These three core types are
always required. MSP Manager also needs the `Users` lookup, and HaloPSA `Agents.csv`. Map technicians
in Configure to import their time.

| Type to exclude | ConnectWise PSA | MSP Manager | HaloPSA |
| --- | --- | --- | --- |
| `assets` | configurations.csv | AssetsView | Assets.csv |
| `contracts` | agreements.csv | ServiceItems and ServiceItemRates | Contracts.csv |
| `products` | products.csv, including unit prices | Unavailable | Items.csv and ItemSuppliers.csv, including prices and supplier offers |
| `attachments` | attachments.csv | TicketsAttachments | Attachments.csv |
| `time_entries` | time_entries.csv | TicketTimeEntriesView | The time on the actions. Actions.csv is still needed for the comments |
| `ticket_comments` | ticket_notes.csv and the first problem note used as the description on direct pulls | TicketsNotes and TicketsResponses | Actions.csv |
| `tickets` | service_tickets.csv | TicketsView | Tickets.csv |

To clear tickets, first clear comments, time entries and attachments. In HaloPSA
one action holds both the comment and its time, so clear time entries before
comments. Contract
drafts and nonbillable time entries do not require catalog products. Excluding
assets or contracts clears corresponding export links with a conversion warning.

Excluded feeds are counted where possible during review and skipped during
download. HaloPSA has no count without a record, so nothing is requested for an
excluded type. Their files may be absent from uploads. Conversion ignores them
even if present. Configure and Preflight show **Excluded by operator** and
any known source count. To import a type later, create another job with the
same source account key, include that type and cover the desired dates.
Existing identity mappings prevent duplicate imports.

For `POST /api/migrations/jobs`, send `"excludeRecordTypes": ["assets", "contracts"]`
alongside the file IDs or connection. For pull recount and start requests,
send the field at the top level or inside `pullOptions`. Omitted options keep
their saved values. Set `since` to `null` to clear the date, or send an empty
array to clear `excludeBoards` or `excludeRecordTypes`.

### Spreadsheet uploads

Send one CSV or XLSX as the raw body to
`POST /api/migrations/spreadsheet/inspect` and
`POST /api/migrations/spreadsheet`. Both require `import_export:manage` and
the headers `x-amp-file-name` (URI-encoded), `x-amp-file-size` (bytes), and
`x-amp-entity-type`. Both check the smaller of the storage upload limit and the 100 MiB request-body
limit. Both verify the declared size against the received bytes.

Inspect returns `headers`, the first five `sampleRows` at most, `rowCount`,
`encoding` (null for XLSX), `encodingAssumed`, `targets`, `anyOf`,
`proposedMapping`, `proposalSource` (`saved` or `inferred`), and
`sourceSignature`. It also returns `inferredMapping` for **Reset to
automatic**, CSV `format` when applicable, and `defaultCurrency` when
configured. An empty proposal lets the user map the columns manually.
Inspection removes its temporary upload before responding and creates no
job or persistent file. Parse errors retain their specific codes and parameters.

To confirm, resend the file to the conversion route with
`x-amp-column-mapping`. Its value is a URI-encoded JSON object keyed by the
source header as shown in the response, limited to 8 KiB after URI encoding.
The route returns `AMP_SPREADSHEET_MAPPING_INVALID` and a `problems` array
for malformed or oversized mappings, unknown source headers or targets,
duplicate targets, and missing requirements. These errors are returned
before persistent storage or job creation. With no mapping header the
converter infers the mapping and rejects a file with no recognized headers.

An accepted upload returns HTTP 201 with the job ID. The Jobs worker
converts and stages it asynchronously, using the confirmed mapping on every
retry. Successful staging of an explicit mapping upserts one automatic
profile per tenant, entity type, and header signature in the same
transaction. Inspection checks matching tenant profiles newest first, filters stale
entries, and proposes the first mapping with entries left. If no matching
profile has usable entries, inspection uses inference. Repeated column
headings receive unique names in column order, such as `Name` and `Name_1`.
Header order affects the signature. Case and surrounding whitespace are ignored.

For Seattle DEV verification, the EE Temporal worker consumes preparation
on `alga-jobs`. The worker (UID 1000) needs write access to the shared
`alga-card_files_data` volume mounted at `/data/files`. The workspace's
existing default ACL grants that access for new directories. Older
web-owned tenant directories may need individual ACLs.

Downloading a source file that can contain rates requires `billing:read`, like
the deferred prices CSV. This covers ConnectWise products and agreements, MSP
Manager service items and rates, combined MSP Manager workbooks, HaloPSA items,
item suppliers and contracts, AMP packages, and every file of an unknown source.

### `connectwise-psa-csv`

In Settings > Migrations, choose **Upload package → ConnectWise PSA (Manage)**
and, for the default selection, supply the six required CSV exports together: `companies.csv`, `sites.csv`,
`contacts.csv`, `service_tickets.csv`, `ticket_notes.csv`, and `configurations.csv`.
Use the documented connector headers. Keep the source account key unchanged for
later exports from that instance; already imported records are skipped. The
browser converts and stages the package before Configure, Preflight, and Apply.
The CLI converter remains available for offline conversion.

You can include four optional exports in the same upload. `products.csv`
supplies products and unit prices, `agreements.csv` supplies contracts,
`time_entries.csv` supplies ticket time and technician identities, and
`attachments.csv` supplies ticket file metadata for the exclusions report.
See `packages/migration-connectors/src/connectwise/README.md` for the columns.

Statuses, priorities, and boards travel as names and are resolved by the
operator during AlgaPSA preflight. Agreement additions, active billing
assignments, invoices and other billing records stay in ConnectWise. SQL
cannot read the file store. See [existing-tenant imports](#existing-tenant-imports-from-external-psas)
for how Alga handles drafts, time, prices and attachments.

### `mspmanager-odata`

In **Settings → Migrations → Upload package**, choose **N-able MSP Manager**.
For the default selection, supply the eight required feeds and any optional feeds together. Upload one
CSV, XLSX or OData JSON file per feed, or a single Excel workbook with one
worksheet per feed. The workbook can have any file name. The connector reads
worksheets by feed name, recognizes generically named worksheets by their
columns and ignores unmatched worksheets. The server converts the upload,
preserving cross-feed references, then opens the ordinary Configure →
Preflight → Apply flow. No terminal, header renaming, or prebuilt AMP package
is required. Missing required feeds, duplicate feeds (including
different formats of the same feed, or a feed sent both as a file and as a
worksheet), worksheets that could match more than one feed, and unknown files
are rejected before staging. The combined upload must fit the 100 MB migration
upload limit, which the dialog checks before sending; if the converted package
fails AMP validation, the dialog lists the validator's findings (up to 200)
instead of a generic error. Temporary source files are removed after
conversion, including failed uploads.
The **Source account key** defaults to `default`. Reuse it for every export from
that MSP Manager account; choose a different key only for a different source
account. Identity is the destination tenant, source account key, entity type,
and source GUID, independently of the file checksum. Reordered files, changed
line endings, and corrected lookup data therefore retain the ledger identity.
Previously imported records are skipped, not updated; the package checksum
records content separately. Keys are case-insensitive and accept 1–80 ASCII
letters, digits, dots, underscores, or hyphens, starting with a letter or digit.

Choose the destination board before mapping ticket statuses, priorities, and
categories. Statuses and categories belong to that board; priorities follow its
custom/ITIL family. Subcategories must belong to the selected parent. Changing
boards clears these selections, including defaults. Saved selections are
checked again on save, preflight, and apply. Unmapped source category names
remain in ticket attributes. Generic single-entity CSV/XLSX and AMP uploads
remain available under the other import-source option.

The default required feeds are `Customers`, `Locations`, `Contacts`, `AssetsView`,
`TicketsView`, `TicketsNotes`, `TicketsResponses` and `Users`. Include `Users`
even when empty. The connector uses it to identify authors and technicians.
See `packages/migration-connectors/src/mspmanager/README.md`
for the feed and column tables.

The source is MSP Manager's Public API: OData v4 at `api.mspmanager.com/odata`,
whose shape is published at `$metadata` and `swagger/v1/swagger.json`. The
account needs a role with the **Read data via Public API** permission.

Each feed is read as `<Feed>.json` (the OData envelope, or a bare array), or as
`<Feed>.csv` / `<Feed>.xlsx` for the Excel and Power BI route N-able documents;
file names and spreadsheet headers are matched case-insensitively. The feeds
may also arrive as one Excel workbook with a worksheet per feed, matched by
worksheet name or, for generically named worksheets, by their columns; the
upload dialog accepts such a workbook as a single file under any name. Downloading
is a separate step — `alga-migrate pull mspmanager-odata` (see [cli.md](cli.md)) —
because a connector is pure and never holds credentials or touches the network.

The puller uses `X-API-Key` or HTTP Basic and requests 30 rows per page. See the
[pull command documentation](cli.md#pull) for
authentication and paging details. No real-account run has been performed.

Notable mapping decisions:

- `TicketsView`, not the plain `Tickets` entity: only the view carries
  `CustomerId`.
- `TicketCustomStatusName` wins over `TicketStatusName`, so a tenant that
  renamed its statuses keeps the name its techs recognise.
- `TicketNumber` travels as `source_ticket_number`; AlgaPSA keeps its own
  `ticket_number` and records the old one beside it. Retained identities display
  without a URL and can be found in MSP, client portal, mobile/REST, bundle,
  and co-managed ticket searches. Numbers are scoped to their source system
  and source account; the same number from another account remains usable.
  Portal visibility controls inclusion in shared search; editing, hiding, or
  removing an origin refreshes the ticket search document.
- A note or response whose `FromAddress` matches an exported contact is
  attributed to that contact; otherwise its author's name is carried as text
  from the `Users` feed. No Alga user is ever created or guessed.
- An author's organization travels only when a feed states it: the customer a
  matched contact belongs to, or the ticket's customer for a sender on one of
  that customer's email domains. A technician's employer appears in no feed, so
  their notes show the name with the source system the history came from, never
  an invented organization.
- `IsPrivate` makes a note internal. A response is what the customer was sent,
  so it is always client-visible.
- Rich-text bodies are reduced to plain text with one diagnostic per feed
  saying formatting was not carried.

Four optional feeds extend the package.

- `ServiceItems` supplies per-customer contracts.
- `ServiceItemRates` supplies named catalog prices.
- `TicketTimeEntriesView` supplies ticket time entries. The connector looks up
  each technician's `UserId` in `Users`.
- `TicketsAttachments` supplies ticket file metadata for the exclusions
  report. The API provides no file contents.

Technician accounts, bills, invoices, projects, queues and queue assignments
stay in MSP Manager. Set up ticket routing in Alga. The connector never reads
knowledge base items, which may contain credentials.

**Verified against the public schema and fixtures only.** The mapping was built
from `$metadata` and the OpenAPI document, and is exercised by anonymized
fixtures; a run against a real MSP Manager account is still owed, and the
descriptor's `sourceSystemVersions` should be narrowed to the account's
version once one has been done.

### `halopsa-rest`

In **Settings → Migrations → Upload package**, choose **HaloPSA**. **Connect**
pulls the account with a HaloPSA API application. **Upload files** takes the CSV
files of an earlier pull. For the default selection, seven are required: `Clients.csv`, `Sites.csv`,
`Users.csv`, `Agents.csv`, `Tickets.csv`, `Actions.csv` and `Assets.csv`. Four
are optional: `Attachments.csv`, `Items.csv`, `ItemSuppliers.csv` and
`Contracts.csv`.

Notable mapping decisions:

- Halo users are a client's contacts. Agents only name authors and technicians.
- An action becomes a comment, and also a time entry when it has time taken. An
  action that does not say whether the customer can see it imports as internal.
- An id that names a record missing from the files is cleared and reported.
- Asset statuses are mapped in **Configure**. An inactive asset is matched to an
  archived status. Inactive clients, sites and users import as active, because
  AMP has no status column for them. Their number is reported.
- Contracts import as inactive drafts without lines. Item prices wait for review
  in Price Books. Supplier offers need `vendor:update`, and `vendor:create` for
  a new vendor.
- After the import, the Alga record for a Halo id is found in
  `migration_identity_mappings` by `source_record_id`. The package also carries
  the ids in `external_identifiers`, which the import does not store.

**Verified against the published API documentation and fixtures only.** It has
not been run against a HaloPSA account. The questions the documentation leaves
open are listed in `packages/migration-connectors/src/halopsa/README.md`, with
the columns of every file.

### Existing-tenant imports from external PSAs

The three PSA connectors export `contracts` and `time_entries` as core AMP records that
can be staged in an existing tenant. Without a fresh installation and all
workspace safety policies, `MigrationStager` rejects packages containing
`attachments` rows or rows in workspace tables such as `time_records`.
`services` is the only workspace table exempt from this check.

- Importing agreements and service items requires `billing:create`. They
  arrive as inactive drafts with inactive client assignments. If the source
  omits currency, the draft uses the client default, then the tenant default,
  then USD. Open **Billing → Client Contracts** and select **Resume** on a
  draft to review it before manual activation.
- Importing time requires `time_entry:create`, access to the ticket and
  permission to log time for the mapped user. In **Configure**, map technicians
  to active MSP staff. Client-side seat technicians are ineligible.
  Preflight warns about unmapped technicians. Apply skips their entries and
  imports mapped time as nonbillable MSP history, even when the source marked
  it billable.
- Download unit prices and service rates in **Preflight** for separate review.
  Apply skips these catalog prices even when Price Books is enabled.
- Each available attachment metadata row produces an `attachment_unreadable`
  entry in `exclusions` with the ticket, file name and size. No connector
  exports attachment files. If metadata is unavailable, there is no inventory.
  Transfer files separately.

### `snipeit`

Imports a Snipe-IT asset register: hardware with its holders and open
checkouts, reconciled against assets that already exist in AlgaPSA.

In **Settings → Migrations → Upload package**, choose **Snipe-IT** and pick an
**Import method**:

- **Connect to Snipe-IT API (read-only)** — enter the **Snipe-IT base URL** and
  an **API token**, then **Pull & start import**. The server pulls the feeds
  with read-only `GET` requests, follows no redirects, and refuses URLs that do
  not resolve to a public address (`AMP_SNIPEIT_URL_UNSAFE`). The token is used
  once for the pull and is never stored, logged, or written into the package.
- **Upload pulled Snipe-IT JSON files** — upload the files written by
  [`alga-migrate snipeit pull`](cli.md#snipeit-pull). `hardware.json` is
  required; each other feed is optional, may appear only once, and unknown file
  names are rejected before staging.

Keep the same **Source account key** for every re-import from one Snipe-IT
instance so matched assets keep their source identity.

The connector reads companies, locations, users, categories, manufacturers,
models, status labels, suppliers, hardware (with custom fields), and the
checkout activity log into an AMP 2 package with `source_system: "snipe-it"`.
Open checkouts travel in the AMP `checkouts` table.

During **Configure**, map Snipe-IT companies, locations, categories, status
labels, and suppliers to clients, client locations, asset types, statuses, and
vendors. Checkout holders that are Snipe-IT users are mapped to client contacts
or to MSP users; MSP users are pre-matched by email or username.

On apply:

- Hardware is imported with serial number, asset tag, purchase and warranty
  data, notes, and custom fields. Before anything is written, each device is
  reconciled against existing assets (including RMM-synced devices), so a
  device the RMM already created is enriched rather than duplicated.
- Each open checkout is recreated through the asset checkout engine with its
  original checkout and expected check-in dates.

Declared omissions: licenses, license seats, accessories, consumables, and
components are not imported by this connector.

## The Alga export producer

`AmpExportService` in `@alga-psa/jobs` extracts a tenant's records and writes them
under the `alga-export` producer with `source_system: "alga-psa"`, using the same
`AmpPackageBuilder` as every connector. It needs tenant credentials, so it is not
part of the connector package.

## Writing a new connector

A connector is one half of a source; the other is a *puller*, which talks to
the source system and produces the files a connector reads. The whole
checklist, including the puller and what a new source does **not** have to
touch, is in [adding-a-source.md](adding-a-source.md).

1. Parse the source export and normalize each file into the engine's input
   shape (headers + rows), reusing `runConversion` for mapping, diagnostics,
   reference rewriting, and validation.
2. Write entity-specific value transforms (dates to RFC 3339 UTC, flags to
   0/1) in the connector, not in the shared engine.
3. Declare coverage and omissions honestly — the descriptor is operator-facing.
4. Add a conformance test with anonymized fixtures covering expected counts,
   reference wiring between entities, and at least one skipped-row diagnostic.
