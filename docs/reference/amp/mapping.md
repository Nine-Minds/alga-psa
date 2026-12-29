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

Under **Settings → Imports & Exports**, choose one CSV or XLSX file and its
record type. Select **Next** to see up to three sample values for each
column. If the file exceeds the displayed limit, split it into smaller files
with the same headers. Check the proposed fields and correct them before selecting
**Import**. A target can be assigned to one column. The required fields
above the grid show what remains to be mapped. For example, contacts need
an email and at least one of First name, Last name, or Full name.

The next upload with the same record type and ordered headers uses the
mapping from successful staging. Header matching ignores case and
surrounding whitespace. Select **Reset to automatic** to use recognized
column names for this upload. Failed jobs leave the saved mapping as it
was. AMP packages already contain their field assignments and use a single
upload step.

**Do not import** leaves the column out of standard AMP fields. Nonempty
unmapped cells on retained rows ordinarily travel as AMP custom field
values, subject to package size limits. Connector-designated metadata
travels in the record's extension data. In Configure, you can match
unmapped asset columns to custom fields of the target asset type.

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
