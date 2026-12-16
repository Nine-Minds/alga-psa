## Choose which migration records to import

Feature #alga-2026-0003620 builds on #alga-2026-0003617 and targets `main`.

Operators can choose record types for ConnectWise PSA and MSP Manager pulls
and uploads. The **Tickets and time entries only** preset keeps ticket
comments and the required client, contact and location records. Excluded
feeds are skipped during copying. Preflight, CSV reports and conversion
notes show exclusions and known source counts. A later import using the
same source account key can add omitted records without duplicating earlier
imports.

## Dependency and origin checks

Both sources create contract drafts against organizations without resolving
catalog lines. Time entries resolve tickets and technician mappings and
write a null service ID. Neither requires products. ConnectWise pulls use
the first problem note for the ticket description, so the picker warns that
excluding comments also omits descriptions on pulls.

I checked every reader of `migration_jobs.pull_options`, including job
creation, pull control, workers, staging, planning and the migration UI.
No reader infers pull origin from a non-null `pull_options`. The UI and
handler use `source_origin`, and pull control also requires a connection.
Uploads can therefore store `excludeRecordTypes` in the existing JSONB
column without enabling pull controls or requiring a schema change.

## Review fixes

The stacked base allowed deferred price downloads without billing access,
shortened saved timestamps in the date field, and lacked translations for
product setup and creation errors. Its upload errors assumed fixed file
counts. This branch fixes those paths. Downloading rates requires import
management and billing read access in addition to import read access.

Partial selection edits preserve saved ticket filters. Recounts keep the
certificate warning even if the new check fails or is cancelled. Uploads
use the shared connector rosters when pull discovery is unavailable.

## Verification

Focused tests cover both connectors, selection validation, permission
checks for products without prices, deferred CSV permissions, concurrent
recounts, upload discovery failures and localized validation messages.

The Citus integration scenario covers a second import that adds assets
without duplicating tickets or time entries. It passed in the earlier card
run. The updated Citus assertions for price access and product counts have
not been run locally.
