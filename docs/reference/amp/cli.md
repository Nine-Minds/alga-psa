# alga-migrate CLI

`alga-migrate` validates and converts local package files. The MSP Manager
and Snipe-IT pull commands also download source feeds through read-only API
requests.
It never connects to a database and cannot mutate an Alga tenant.

```text
alga-migrate validate <package.amp>        Validate a package
alga-migrate inspect <package.amp>         Print manifest, tables, row counts
alga-migrate csv <convert-config.json>     Convert CSV/XLSX files into a package
alga-migrate package check <package.amp>   Validate and summarize
alga-migrate package sample <out.amp>      Write the canonical sample package
alga-migrate mspmanager pull <out-dir>     Download N-able MSP Manager feeds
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

## mspmanager pull

Downloads the eight N-able MSP Manager feeds the `mspmanager-odata` connector
reads (`Customers`, `Locations`, `Contacts`, `AssetsView`, `TicketsView`,
`TicketsNotes`, `TicketsResponses`, `Users`) into `<out-dir>` as one
`<Feed>.json` per feed, then prints per-feed record and page counts as JSON.
Hand the directory to the connector to produce a package.

This is the only part of the migration tooling that makes a network request,
and it is deliberately not in the connector: a connector is pure and must
never hold a credential. Three properties it keeps:

- **Read-only.** Every request is a `GET`. There is no code path that can
  issue `PUT`, `POST`, `PATCH` or `DELETE`, even though the API has write
  endpoints.
- **Complete.** Paging follows `@odata.nextLink`, and `$skip` when the service
  sends none, until a short page ends the feed — a dump is never a silent
  first page.
- **Credentials stay in memory.** They are sent as a request header only, and
  never written to the dump directory, to any file, or to any output line.

| Option | Meaning |
| --- | --- |
| `--base-url <url>` | OData service root (default `https://api.mspmanager.com/odata`) |
| `--page-size <n>` | Records per request: 10, 20 or 30 (default 30) |

Credentials come from `MSPMANAGER_API_KEY`, or `MSPMANAGER_USERNAME` with
`MSPMANAGER_PASSWORD` (the Basic route N-able documents for Excel and Power
BI), and are prompted for with echo suppressed when neither is set. The
account's role needs the **Read data via Public API** permission; a 401 or 403
says so rather than failing silently.

```bash
MSPMANAGER_API_KEY=… npx alga-migrate mspmanager pull ./mspm-dump
```

Authenticated pagination is restricted to the configured API origin and base
path. Redirects are refused before credentials can be forwarded; configure the
canonical endpoint explicitly if the service has moved. API-key mode sends
`X-API-Key` only; Basic mode sends the Basic authorization header. Credentials
are never added to dump metadata.

The [public OpenAPI](https://api.mspmanager.com/odata/swagger/v1/swagger.json),
checked on 2026-12-03, declares the `X-API-Key` header and HTTP Basic as
alternative security schemes. All eight feed GETs declare `$top` values of
10, 20 and 30; other page sizes are rejected locally before any request or
directory creation. The schema publishes no request-rate limit or retry
policy. Requests run sequentially, and a non-success response (including 429)
stops the pull without saving a partial feed. A real-account run is still owed.
