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

| Source | What it downloads |
| --- | --- |
| `mspmanager-odata` | The eight N-able MSP Manager OData feeds the `mspmanager-odata` connector reads (`Customers`, `Locations`, `Contacts`, `AssetsView`, `TicketsView`, `TicketsNotes`, `TicketsResponses`, `Users`), one `<Feed>.json` each |
| `connectwise-psa-csv` | The six ConnectWise PSA tables the `connectwise-psa-csv` connector reads (`companies.csv`, `sites.csv`, `contacts.csv`, `service_tickets.csv`, `ticket_notes.csv`, `configurations.csv`), read over a read-only SQL Server connection |

| Option | Meaning |
| --- | --- |
| `--since <date>` | Only tickets created or updated on or after this date, with their comments. Organizations, locations, contacts and assets are always complete |
| `--exclude-board <id>` | Leave out a board's tickets and their comments; repeatable. Refused for a source without boards |
| `--base-url <url>` | Override the source's base-URL connection field, instead of `ALGA_PULL_BASE_URL` |
| `--allow-private-addresses` | Permit a private, loopback, link-local or metadata destination — how to point the command at a local mock |

A pull is the only part of the migration tooling that makes a network request,
and it is deliberately not in the connector: a connector is pure and must
never hold a credential. Four properties it keeps:

- **Read-only.** Every request for data is a `GET`. The one `POST` the
  transport can make is to a source's OAuth token endpoint, when its connection
  declares that grant — no source shipped today does. Nothing can issue `PUT`,
  `PATCH` or `DELETE`, even though the APIs have write endpoints.
- **Complete.** Paging follows `@odata.nextLink`, and `$skip` when the service
  sends none, until a short page ends the feed — a dump is never a silent
  first page.
- **Referentially closed.** A `--since` pull keeps a comment only when its
  ticket was selected, so no pulled row references a record that is not in the
  files.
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
`mandatory`) and `ALGA_PULL_TRUST_SERVER_CERTIFICATE`. The session reads only:
read-only intent, `READ UNCOMMITTED`, six constant statements with bound
parameters, keyset batches by primary key.

Adding a source is additive — a puller module and a registry line. The whole
checklist is in [adding-a-source.md](adding-a-source.md).

The [public OpenAPI](https://api.mspmanager.com/odata/swagger/v1/swagger.json),
checked on 2026-12-03, declares the `X-API-Key` header and HTTP Basic as
alternative security schemes. All eight feed GETs declare `$top` values of
10, 20 and 30; a pull asks for the largest, 30. The schema publishes no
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
