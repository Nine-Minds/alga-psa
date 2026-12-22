## Choose which migration records to import

Feature #alga-2026-0003620 builds on #alga-2026-0003617 (PR #4848, merged) and targets `main`.

Operators can choose record types for ConnectWise PSA and MSP Manager pulls
and uploads. The **Tickets and time entries only** preset keeps ticket
comments and the required client, contact and location records. Excluded
feeds are skipped during copying. Preflight, CSV reports and conversion
notes show exclusions and known source counts. A later import using the
same source account key can add omitted records without duplicating earlier
imports.

Links to an excluded type are cleared with one warning per file and column,
including the number of rows affected. The exclusion rows in both preflight
CSVs follow the reader's language.

**Pull again** on a saved connection starts with every record type selected,
as it does with excluded boards. Operators choose exclusions again in the
review step.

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

## Fixes outside record selection

PR #4848 and this branch fixed several of the same problems separately. The
merge keeps the code from `main` for time and contract write permissions,
deferred price downloads, date validation and translated findings. These
fixes remain because `main` does not have them:

- **Source file downloads:** files that can contain rates require
  `billing:read`, like the deferred prices CSV. Job details hide their links,
  and monetary conversion warnings omit the source value without that grant.
- **Malformed MSP Manager JSON:** the error names the feed and no longer
  quotes the input or the working path.
- **Source dates with an offset:** an impossible date such as February 30 is
  rejected before the offset can shift it into March.
- **Pull limits:** counts follow AMP tables. Two comment feeds share one
  limit, and a priced product also counts as a price.
- **Pull review:** a recount supersedes the running check, and a changed feed
  list needs a new review. Partial edits keep saved filters and timestamps.
- **Mobile project tasks:** rows and totals show elapsed time even if only
  part of the work is billable.
