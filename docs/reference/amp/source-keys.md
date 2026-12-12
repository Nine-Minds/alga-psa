# Source keys and idempotency

## The three identifiers on every record

- **`package_record_id`** exists only inside one package file. It links
  records to each other (a comment to its ticket) and is the unit of
  per-record reporting. It carries no meaning across packages.
- **`source_record_id`** is the record's durable key in the source system —
  the ConnectWise ticket ID, the CSV row's account number. It must be stable
  across exports of the same source.
- **`external_identifier_namespace`** scopes `source_record_id`. Two source
  systems (or two instances of the same system) can both have a ticket `1001`;
  the namespace keeps them distinct. Producers should build it from the source
  system plus instance, e.g. `connectwise:na.myco.com`.

## The idempotency contract

Alga records every applied record in an identity ledger keyed by
`(tenant, namespace, entity_type, source_record_id)`. At preflight the planner
(`server/src/lib/migrations/reconciliation.ts`) gives every staged record one
planned outcome, persisted on `migration_staged_records.planned_outcome`:

- Ledger entry exists → **`skipped`**: already applied, whatever its current
  field values.
- No ledger entry, and exactly one existing tenant record matches on a natural
  key (below) → **`matched`**: apply enriches that record in place and writes
  the ledger entry, so later runs skip it.
- No ledger entry, and more than one existing record matches on the first key
  that matches anything → **`conflict`**. The candidates are kept in
  `planned_conflict_candidates`, and preflight raises the blocking issue
  `RECONCILIATION_CONFLICT` until an operator resolves it (see
  [Resolving conflicts](#resolving-conflicts)).
- Otherwise → **`new`**: the record is created and the ledger entry is written
  in the same transaction as the creation.

Natural keys, tried in order; comparison is trimmed and case-insensitive:

| Entity | Keys |
| --- | --- |
| `organizations` | `name` |
| `locations` | `name` + `address_line1` within the resolved client; `city`, `country_code` and `postal_code` must also agree when supplied |
| `contacts` | `email` within the resolved client |
| `assets` | `serial`, `mac`, `asset_tag` (tenant-wide), then `hostname_or_name` within the client (`@alga-psa/assets/lib/assetMatchResolver`) |
| `products` | `sku`; a match is counted under `toSkipIdentityMapped` and left unchanged |

A matched or skipped organization passes its client id down to its locations,
contacts and assets, which is why their keys are scoped to the client.

Enrichment of a matched record (`reconciliationEnrichment.ts`):

- Organizations, locations and contacts: only fields that are empty on the
  existing record are filled.
- Assets: `name`, `serial_number`, `manufacturer` and `model` are filled only
  when empty, so values written by an RMM integration are never overwritten
  (per-field `importer_wins_fields` on the staged record can override this).
  `asset_tag`, purchase and warranty fields, order number, vendor, mapped
  custom fields and the notes document are importer-owned and take the
  package's value.
- The per-field plan is stored in `planned_field_differences`. Enriched rows
  are recorded with `action = 'created'`, so a run that only enriched is not
  reported as "Nothing imported".

A supplied `asset_tag` (or legacy `tag`) is kept verbatim instead of drawing a
new tag from the tenant sequence. A tag already claimed by another asset in
`asset_tag_claims`, or repeated within the same batch, becomes a conflict and
raises the blocking issue `ASSET_TAG_CONFLICT`. Conflicts can be resolved by
fixing the source data or the tenant data and re-running preflight, or
interactively in the preflight screen.

### Resolving conflicts

Preflight's **Reconciliation preview** lists every staged record by planned
outcome (`matched`, `new`, `skipped`, `conflict`, `blocked`) with its match key,
target display names (never raw UUIDs), and per-field differences
(`migrationPreflightService.ts`). An operator resolves each conflict, and the
choice is stored on `migration_staged_records.conflict_resolution` (jsonb):

- `match` (**Use target**) with a `targetEntityType` / `targetEntityId` chosen
  from the candidates: the record becomes `matched` against that row. If the
  target row no longer exists when reconciliation runs again, including the
  re-check at apply time, the record falls back to `conflict` so apply never
  runs against a missing row. Matching an asset other than the owner of a
  colliding supplied tag still surfaces the tag collision.
- `create_new` (**Create new**): the record becomes `new`. A colliding
  `asset_tag` is replaced by a fresh tag from the tenant sequence, and a
  colliding product SKU is omitted; both add an outcome warning. `create_new`
  rows are excluded from later intra-batch and external tag-conflict checks.
- `skip` (**Skip**): the record becomes `skipped` and is not applied.

On `matched` records the operator can also tick **Importer wins** per field.
This writes `importer_wins_fields`, so the package value overwrites a
fill-empty or RMM-owned field that enrichment would otherwise keep.
Importer-owned fields, and fields that are empty on the existing record, need no
override. Resolutions and overrides survive re-preflight. They cannot be changed
while the job is applying. `executeMigrationJob` refuses to queue
`migration_apply` while any conflict is unresolved, and the **Run migration**
button stays disabled.

Consequences producers can rely on:

- Re-uploading the same package never duplicates records.
- A retried or resumed job re-applies only records without ledger entries.
- Uploading a *newer export* of the same source creates only records that are
  new in the source. Records already in the ledger are not updated —
  update-by-source-key is a v2 feature with a per-entity merge policy.
- Importing into a tenant that already holds the same clients, contacts or
  assets (for example from an RMM sync or a spreadsheet) matches them by the
  natural keys above instead of duplicating them.

Matching is exact after normalization, never fuzzy: "Acme Inc" and "Acme,
Inc." are different organizations. Two existing records that share a key are
never silently picked between; the staged record becomes a conflict.

## Choosing keys well

- Never synthesize `source_record_id` from mutable fields (names, emails). If
  the source has no stable key, derive one deterministically (e.g. the row
  number of a frozen export file) and keep the export file.
- Use one namespace per source instance, and reuse it exactly for later
  exports of that instance — the ledger only protects you if the namespace is
  stable.
- Record additional cross-system keys in `external_identifiers`; they are
  preserved for lookup but are not idempotency anchors.
