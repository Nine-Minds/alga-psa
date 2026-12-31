# Mapping AMP entities into Alga

## Vocabulary

The package says **organizations**; Alga maps them to **clients**. The rename
happens in exactly one documented step (the organization applier); nothing
else in the pipeline uses the internal noun.

| AMP entity | Alga target |
| --- | --- |
| organizations | `clients` |
| locations | `client_locations` |
| contacts | `contacts` |
| tickets | `tickets` |
| ticket_comments | `comments` |
| assets | `assets` |
| products | `service_catalog` (`item_kind = 'product'`) plus `service_prices` |
| vendor_products | `vendors` (created or matched by name) and `vendor_products` |

## Operator-supplied configuration at preflight

Packages carry source *names*, never Alga IDs. Before a job can run, the
operator resolves tenant reference data — required, never guessed:

- **Tickets:** target board; a status mapping (source `status_name` → tenant
  status); a priority mapping (source `priority_name` → tenant priority); a
  default requester client for tickets whose organization cannot be resolved;
  optionally a default assignee (absent means unassigned).
- **Assets:** an asset type mapping (source `asset_type_name` → tenant asset
  type).
- **All entities:** a default client for orphaned children (records whose
  organization reference is absent or unresolved).

Safe to auto-create during application: locations under a resolved
organization, contacts under a resolved organization, and tags. Never
auto-created: boards, statuses, priorities, asset types, users, or anything
else that changes tenant-wide taxonomy.

## CSV/XLSX mapping profiles

When you confirm a mapping and start a spreadsheet import in **Settings →
Imports & Exports**, Alga remembers the mapping. A later upload proposes the
latest confirmed mapping for the same tenant, record type, and ordered list of
headers. Header matching ignores case and surrounding whitespace. Adding,
removing, or reordering columns changes the match, including blank columns and
columns you left unmapped. Repeated headers match by position. For example,
`Name, Name, Email` and `Name, name, Email` share a mapping, while a file
with a literal `Name_1` in the second column has its own mapping.

The mapping step labels the proposal **Saved mapping**. Select **Reset to
automatic** to restore the mapping inferred from the current spreadsheet.
Starting that import remembers the mapping you confirm. Files that skip the
mapping step use automatic mapping and leave saved mappings intact.

Repeated Excel headers get the same suffixes as repeated CSV headers. For
example, `Name, Name, Email` appears as `Name, Name_1, Email`. You can map the
two name columns separately.

## Placement rules

- A location whose organization resolves is created under it; the
  one-default-location invariant of the client is preserved.
- A contact or asset without a resolvable organization goes to the operator's
  default client.
- A ticket whose organization cannot be resolved uses the default requester
  client.
- A comment is only applied when its ticket applied (dependency order:
  organizations → locations → contacts → tickets → comments → assets → products →
  vendor_products).
