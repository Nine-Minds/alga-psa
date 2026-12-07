# Alga Migration Package (AMP)

An AMP is a ZIP package with a canonical SQLite interchange database and
content-addressed files. It carries an MSP's book of business —
organizations, locations, contacts, tickets, ticket comments, assets,
products, and vendor price lists — from any source system into AlgaPSA. The product is the contract, not the
container: SQLite is only a portable relational file that consumers read with
parameterized SELECTs. It is never attached to Postgres, never executed, and
never trusted.

| Document | Contents |
| --- | --- |
| [spec.md](spec.md) | Format v2: ZIP layout, tables, manifest, values, digests, compatibility |
| [data-dictionary.md](data-dictionary.md) | Every table and column, with requiredness and semantics |
| [mapping.md](mapping.md) | How canonical entities map into Alga, and what operators configure at preflight |
| [source-keys.md](source-keys.md) | Source keys, namespaces, and the idempotency contract |
| [security.md](security.md) | Security boundaries, limits, and consumer obligations |
| [cli.md](cli.md) | `alga-migrate` commands and exit codes |
| [connectors.md](connectors.md) | The connector contract, conformance, built-in connectors, and the Alga export producer |

## Packages

- `@alga-psa/migration-spec` — the contract: table/column allowlists, JSON
  Schemas, limits, error codes, canonical DDL.
- `@alga-psa/migration-sdk` — ZIP builder, verified read-only reader, validator, and
  conformance helpers for producing and checking packages.
- `@alga-psa/migration-cli` — `alga-migrate`; validates, inspects, and
  converts without any database access.
- `@alga-psa/migration-connectors` — the CSV/XLSX converter and community
  source-system connectors. Connector authors depend on the spec and SDK only,
  never on AlgaPSA server internals.

## Producing a package

Build packages with `AmpPackageBuilder` (or any tool that emits the canonical
schema), then validate:

```bash
alga-migrate validate acme-migration.amp
```

A package that validates cleanly here will pass AlgaPSA's server-side
inspection; the server additionally applies tenant-scoped mapping and
reference-data checks during preflight.

For customer workspace exports and installation imports, see [Workspace import](workspace-import.md).

## Existing-tenant apply deployment

The application and migration handler need `DB_HOST_ADMIN` and `DB_PORT_ADMIN`
set to the direct PostgreSQL endpoint for the same database as the application
pool. Compose supplies these separately from the PgBouncer `DB_HOST` / `DB_PORT`.
Despite their names, the lock connection uses the application's database user,
password, database name, and TLS configuration; it does not use admin credentials.
Missing direct endpoint configuration fails explicitly rather than falling back
to the pool.

Apply and failure reconciliation use a dedicated session advisory lock scoped
by tenant and migration job. That session spans independently committed ledger
batches and closes on completion or failure. It must bypass PgBouncer transaction
pooling, which cannot retain session locks safely. The session holds no open
transaction while importing, so deployment idle-transaction timeouts do not
expire an otherwise active migration's lock.

## UI localization and diagnostic limits

The AMP UI in Settings > Imports & Exports and the workspace export screen uses
`msp/settings` and `msp/licensing`, with built-in asset type labels reused from
`msp/assets`. German, Latin American Spanish, French, Italian, Dutch, Polish,
Brazilian Portuguese, and Swedish cover the UI labels,
job and entity progress states, lifecycle steps, all AMP entities, native target
entity labels, custom field kinds, and run/cancel controls. Identifiers, source
headers, user-defined names, and downloaded report data remain unchanged.
Only unchanged seeded asset type names are translated; tenant overrides and
custom type names retain their original text and saved slugs.
Shared dropdown clear actions and client picker search, empty states, filters
and known client types use `common` and `msp/clients` translations. Loaded client
labels follow language changes without repeating searches. AMP timestamps use
the selected application locale (es-419 and pt-BR for Spanish and Portuguese),
while preserving the viewer’s timezone.

Known action failures are translated at the presentation boundary, including
permission failures and operations disallowed in a known job state. Errors
already on screen follow language changes without repeating requests or
resetting configuration edits. Preflight messages are translated where their
codes and structured fields retain the full
meaning: fixed configuration failures, SKU matches, unresolved vendor products,
orphan records, missing location addresses, and missing required custom fields.
The unknown-table upload diagnostic is translated using its `table` field.

The following server diagnostics can still contain English. They are preserved
rather than replaced with a generic message that would hide useful details:

- Upload and spreadsheet conversion diagnostics may embed source headers,
  values, schema details, or reasons in `message` without separate parameters.
  Their codes and table/record identifiers remain visible; the captions are
  localized. A code shared by multiple diagnostic variants is not enough to
  reconstruct each message safely.
- Dynamic preflight details such as unmapped names, invalid custom field values,
  missing target mappings, and the new-product service-type count lack all the
  structured translation parameters. Unknown codes, or known codes missing
  required fields, retain their original message.
- Persisted job errors, record-error arrays, and unrecognized server-action
  errors are free-text diagnostics and can contain English. CSV/JSON reports
  retain their server data and protocol values.
- Workspace export submits a native form to a new tab. Failures from
  `ee/server/src/lib/co-managed/ampExportHandler.ts` render English JSON in that
  download tab. Localizing those responses requires server response changes;
  the translated export screen does not intercept or buffer the download.

Removing these exceptions requires a separate diagnostic contract with stable
message codes and interpolation fields. This translation sweep does not change
migration behavior, API payloads, database records, or the native export form.
Afrikaans is excluded pending its separate native-speaker glossary review.
