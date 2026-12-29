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

## CSV/XLSX column mapping

Under **Settings → Imports & Exports**, choose a spreadsheet and its record type.
For files up to 64 MiB, select **Next** to see sample values and the fields
inferred from the headers. Review the proposed matches before uploading. For
contacts, match an email column and at least one name column. You can use a
single full-name column.

Unmapped columns are kept as extra fields. If several columns map to one
field, the converter keeps one value per row. Check the proposed matches for
each new upload. A job retry reuses the mapping confirmed for that job.

Larger spreadsheets use automatic header matching. Canonical AMP packages
already contain mapped records and go directly to upload.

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
