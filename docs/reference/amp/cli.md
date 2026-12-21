# alga-migrate CLI

`alga-migrate` validates and converts local package files. The `pull` command
also downloads a source system's feeds, through read-only API requests or a
read-only database session, and the `snipeit pull` command does the same for
Snipe-IT's REST API. Neither connects to an *Alga* database, and neither can
mutate an Alga tenant.

```text
alga-migrate validate <package.amp>        Validate a package
alga-migrate inspect <package.amp>         Print manifest, tables, row counts
alga-migrate csv <convert-config.json>     Convert CSV/XLSX files into a package
alga-migrate package check <package.amp>   Validate and summarize
alga-migrate package sample <out.amp>      Write the canonical sample package
alga-migrate pull <source> <out-dir>       Download a source system's feeds
alga-migrate mspmanager pull <out-dir>     Alias for "pull mspmanager-odata"
alga-migrate snipeit pull <out-dir>        Download Snipe-IT API feeds
```

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success; for `validate`/`package check`, the package is valid |
| 2 | The package failed validation; diagnostics are on stdout |
| 3 | I/O or conversion failure (unreadable file, converter error) |
| 64 | Usage error |

## validate

Prints the validation result as JSON: `valid`, `diagnosticCount` (the total
number of findings), `diagnostics` (a sample of at most 500 findings, each
with a stable `code` from the spec, plus table/record/field context), the
parsed `manifest`, and per-table `rowCounts`. The number of omitted findings
is `diagnosticCount - diagnostics.length`.

## inspect

Opens the package read-only and prints the manifest row, the table list, and
row counts without running full validation. Use it to see what a package
claims before validating a large file.

## csv

Converts one or more CSV/XLSX files into a single AMP package. The config
file lists the output path, namespace, source system, and one entry per
entity:

```json
{
  "outputPath": "acme.amp",
  "namespace": "acme-csv:2026-08",
  "sourceSystem": "csv-export",
  "files": [
    {
      "entityType": "organizations",
      "path": "orgs.csv",
      "mapping": { "Company Name": "name", "Account #": "source_record_id" }
    }
  ]
}
```

See [mapping.md](mapping.md) for mapping semantics. The converter records
skipped rows and truncated values in `package_diagnostics` with source row
numbers.

## package check

Runs full validation and prints a summary: package id, format version,
producer, source system, per-table row counts, `diagnosticCount` (the total
number of findings), and `diagnostics` (a sample of at most 500 findings).
The number of omitted findings is `diagnosticCount - diagnostics.length`.

## package sample

Writes the canonical dependency-complete sample package (one record per
entity group plus auxiliary rows). Useful for exercising pipelines and as a
producer reference.

## pull

Downloads a source system's feeds into `<out-dir>`, in exactly the shape an
operator's own export would have had, then prints per-feed record counts as
JSON. Hand the directory to the connector of the same name to produce a
package. The same pull runs inside the product as the `migration_pull` job, from
the same puller module in `@alga-psa/migration-sources`: this command is the
terminal's way into it.

| Source | Required exports | Optional exports |
| --- | --- | --- |
| `mspmanager-odata` · 12 N-able MSP Manager OData feeds, one `<Feed>.json` each | `Customers`, `Locations`, `Contacts`, `AssetsView`, `TicketsView`, `TicketsNotes`, `TicketsResponses`, `Users` | `ServiceItems`, `ServiceItemRates`, `TicketTimeEntriesView`, `TicketsAttachments` |
| `connectwise-psa-csv` · 10 ConnectWise PSA base tables, one CSV each | `companies.csv`, `sites.csv`, `contacts.csv`, `service_tickets.csv`, `ticket_notes.csv`, `configurations.csv` | `products.csv`, `agreements.csv`, `time_entries.csv`, `attachments.csv` |
| `halopsa-rest` · 11 HaloPSA resources, one CSV each | `Clients.csv`, `Sites.csv`, `Users.csv`, `Agents.csv`, `Tickets.csv`, `Actions.csv`, `Assets.csv` | `Attachments.csv`, `Items.csv`, `ItemSuppliers.csv`, `Contracts.csv` |

By default the pull attempts all exports. Check the reported counts and warnings for
unavailable optional feeds before conversion. MSP Manager reads rates through
`ServiceItems?$expand=ServiceItemRates`. All three sources supply attachment
metadata only. See [existing-tenant imports](connectors.md#existing-tenant-imports-from-external-psas)
for what Alga applies and what you must transfer separately.

| Option | Meaning |
| --- | --- |
| `--since <date>` | Select tickets created or updated on or after this date |
| `--exclude-type <type>` | Skip all feeds for a [record type](connectors.md#choosing-record-types). Repeat for each type. |
| `--exclude-board <id>` | Leave out a board's tickets. Repeatable. Refused for a source without boards |
| `--base-url <url>` | Override the source's base-URL connection field, instead of `ALGA_PULL_BASE_URL` |
| `--allow-private-addresses` | Permit a private, loopback, link-local or metadata destination — how to point the command at a local mock |

To keep tickets, comments, time entries and the required client data, start
with an empty output directory. For ConnectWise, use the following command.

```bash
npx alga-migrate pull connectwise-psa-csv ./cw-history \
  --exclude-type assets --exclude-type contracts --exclude-type products --exclude-type attachments
```

For HaloPSA, use the same flags. For MSP Manager, omit the products flag. Unknown types and exclusions that
would leave a dependency missing are refused before any feed is copied.
When uploading the resulting files, select the same exclusions in the dialog.
For programmatic conversion, pass the returned `options.excludeRecordTypes`
to `produce()`. Exclusions do not remove files from a previous pull.

A pull is the only part of the migration tooling that makes a network request,
and it is deliberately not in the connector: a connector is pure and must
never hold a credential. Four properties it keeps:

- **Read-only.** Every request for data is a `GET`. The one `POST` the
  transport can make is to a source's OAuth token endpoint, when its connection
  declares that grant, as HaloPSA's does. Nothing can issue `PUT`,
  `PATCH` or `DELETE`, even though the APIs have write endpoints.
- **Complete.** Paging follows `@odata.nextLink`, and `$skip` when the service
  sends none, until a short page ends the feed — a dump is never a silent
  first page.
- **Referentially closed.** Comments, time entries and attachment metadata
  follow the selected tickets regardless of their own dates. Ticket filters
  leave all other feeds complete, including products, agreements, service
  items and rates.
- **Credentials stay in memory.** They are sent as a request header only, and
  never written to the dump directory, to any file, or to any output line.

The destination is held to the product's outbound policy: **HTTPS only, and a
publicly routable address only**. A host that resolves to a loopback, private,
link-local or cloud-metadata address is refused as `source_address_refused`
before anything connects — pass `--allow-private-addresses` to reach a local
mock of a source, which is the deployment setting's equivalent for the
terminal. A pull that fails part-way removes the feed file it had started, so a
dump directory never holds a half-written feed.

The connection is read field by field from `ALGA_PULL_<FIELD>` environment
variables — `ALGA_PULL_API_KEY`, `ALGA_PULL_USERNAME`, `ALGA_PULL_PASSWORD`,
`ALGA_PULL_BASE_URL` for MSP Manager, and the older `MSPMANAGER_<FIELD>` names
still work — and prompted for with echo suppressed on a terminal when they are
unset. For MSP Manager the account's role needs the **Read data via Public
API** permission; a 401 reports refused credentials and a 403 reports the
missing permission, rather than failing alike.

```bash
ALGA_PULL_API_KEY=… npx alga-migrate pull mspmanager-odata ./mspm-dump
ALGA_PULL_API_KEY=… npx alga-migrate pull mspmanager-odata ./mspm-delta --since 2026-06-01
```

Authenticated pagination is restricted to the configured API origin and base
path. Redirects are refused before credentials can be forwarded; configure the
canonical endpoint explicitly if the service has moved. API-key mode sends
`X-API-Key` only; Basic mode sends the Basic authorization header. Credentials
are never added to dump metadata. 429 and 503 are retried for as long as the
service's `Retry-After` asks, within a bound; the rest of the status vocabulary
maps to a named failure rather than an opaque error.

For ConnectWise the connection is the SQL login: `ALGA_PULL_HOST`,
`ALGA_PULL_PORT`, `ALGA_PULL_DATABASE`, `ALGA_PULL_USERNAME`,
`ALGA_PULL_PASSWORD`, `ALGA_PULL_ENCRYPTION` (`strict` for TDS 8.0, or
`mandatory`) and `ALGA_PULL_TRUST_SERVER_CERTIFICATE`. The SQL Server session
uses read-only intent and `READ UNCOMMITTED`. Ten export statements use bound
parameters and keyset batches by primary key. The puller also queries row
counts and boards.

Grant the login `SELECT` on the following tables for a complete pull.

| Exports | Base tables | Additional tables read |
| --- | --- | --- |
| Companies, sites and contacts | `Company`, `Company_Address`, `Contact` | None |
| Tickets and notes | `SR_Service`, `SR_Detail` | `SR_Status`, `SR_Urgency`, `SR_Board` |
| Configurations | `Config` | `Config_Type`, `Manufacturer` |
| Products and agreements (optional) | `IV_Item`, `AGR_Header` | None |
| Ticket time (optional) | `Time_Entry` | `SR_Service`, `Member` |
| Attachment metadata (optional) | `Doc_Attach` | `SR_Service` |

The in-app connection check tests each export statement once if it can
count the base table. Review any unreadable tables before copying. For
example, without read access to `Member`, the pull can skip `time_entries.csv`
even when the login can read `Time_Entry`.

### HaloPSA

The connection comes from **Config → Integrations → Halo API** in HaloPSA:
`ALGA_PULL_BASE_URL` (the resource server), `ALGA_PULL_AUTH_URL` (the
authorisation server), `ALGA_PULL_TENANT` for an account HaloPSA hosts,
`ALGA_PULL_CLIENT_ID`, `ALGA_PULL_CLIENT_SECRET` and `ALGA_PULL_SCOPE` (default
`all`). Give the API application read permissions only. HaloPSA also limits it
to what its linked agent can see.

```bash
ALGA_PULL_CLIENT_ID=… ALGA_PULL_CLIENT_SECRET=… ALGA_PULL_TENANT=acme \
ALGA_PULL_BASE_URL=https://acme.halopsa.com/api ALGA_PULL_AUTH_URL=https://acme.halopsa.com/auth \
  npx alga-migrate pull halopsa-rest ./halo-dump
```

HaloPSA allows 700 requests in five minutes, and the history of each ticket
takes one request. Plan for about 8,000 tickets an hour at most: 50,000 tickets
take about 6 hours. Tickets with attachments, items and contracts take one
request more each. In the product, the copy runs in the background and continues
from the last stored part after a restart.

`--since` compares a ticket's last update, or its opening date, with the date.
`--exclude-board` takes a HaloPSA team id. Both are applied while the tickets are
read, so the review step shows the filtered count as unknown.

The puller fails rather than store part of a list. It stops when a list ends
below the count HaloPSA reports, when a ticket's history comes back short, and
when the ticket list leaves closed tickets out. It does not store password
fields, encrypted custom fields, or custom fields named like a credential.

This follows HaloPSA's published documentation and has not been run against a
real account.

Adding a source is additive — a puller module and a registry line. The whole
checklist is in [adding-a-source.md](adding-a-source.md).

The [public OpenAPI](https://api.mspmanager.com/odata/swagger/v1/swagger.json),
checked on 2026-12-03, declares the `X-API-Key` header and HTTP Basic as
alternative security schemes. The puller requests pages of 30 rows and
follows `@odata.nextLink` for expanded rates too. The schema publishes no
request-rate limit or retry policy. Requests run sequentially, one feed at a
time.

## snipeit pull

Downloads the Snipe-IT REST API v1 feeds the `snipeit` connector reads
(`companies`, `locations`, `users`, `categories`, `manufacturers`, `models`,
`statuslabels`, `suppliers`, `hardware`, `activity`) into `<out-dir>`, one
`<feed>.json` per feed. Upload the files under **Settings → Migrations →
Upload package → Snipe-IT → Upload pulled Snipe-IT JSON files**.

| Option | Meaning |
| --- | --- |
| `--base-url <url>` | Snipe-IT instance URL (required, e.g. `https://snipeit.example.com`) |
| `--page-size <n>` | Records per request: 1..500 (default 500) |

The API token comes from `SNIPEIT_API_TOKEN` or a masked prompt. It is never
written to disk, to the dump directory, or to any output. Every request is a
read-only `GET`.

```bash
SNIPEIT_API_TOKEN=… npx alga-migrate snipeit pull ./snipeit-dump --base-url https://snipeit.example.com
```
