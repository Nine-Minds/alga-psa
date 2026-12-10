# Scratchpad — Pulling migration sources from the source system

## Why this plan exists (2026-12-10)

The first production imports after background conversion shipped all stalled at
the same place: getting a correct export. What went wrong, with identifiers
removed:

- A workbook built with Excel's OData connector had four of seven required
  feeds, the plain `Tickets` table in place of `TicketsView`, sheet names with
  Excel's ` (2)` suffix, and after sheets were deleted, a thousand blank rows on
  each remaining sheet. Excel cells also cap at 32,767 characters.
- The connector's worksheet matching (name, then columns at 50%) took sheets
  that merely reference a feed for the feed itself, so the errors named the
  wrong feeds. Fixed separately in PR #4724.
- A licensed desktop Excel is required for the OData route; an unlicensed
  install opens view-only and the browser Excel has no OData connector. Google
  Sheets has none either.
- A ConnectWise database export needed a SQL client, a TDS 8.0 capable driver
  (`encrypt=strict`), an allowlisted source address, and six queries that took
  several rounds to get right.

## ConnectWise query lessons to carry into `connectwise/queries.ts`

- The reporting view for service tickets is too slow to export and one export
  from it truncated mid-row. Read base tables (`SR_Service`, `SR_Status`,
  `SR_Urgency`, `SR_Board`, `SR_Detail`, `Company`, `Company_Address`,
  `Contact`, `Config`, `Manufacturer`).
- The view's description column is every discussion note concatenated. The
  ticket description is the first note with the problem flag, by `OUTER APPLY`.
- `Contact_RecID = 0` means none: `NULLIF(Contact_RecID, 0)`.
- Notes come from `SR_Detail`; the internal flag is the internal-analysis flag.
- Emit timestamps as `CONVERT(varchar(19), col, 126) + 'Z'`.
- Contacts came from the contact reporting view in the manual export; confirm
  whether the base table plus its communication rows gives the same email and
  phone before fixing the statement.
- Row counts from the proven manual export are the acceptance reference for the
  puller's output (kept in the ticket, not here).

## Existing pieces to reuse

- `packages/migration-cli/src/mspmanagerPull.ts` — the pull: feeds list
  (`MSPMANAGER_PULL_FEEDS`), paging to a short page, API key or Basic, origin
  and base-path restriction on paging links, redirects refused. Its docs say no
  real-account run has been performed.
- `packages/core/src/lib/net/safeFetch.ts` — outbound URL policy with address
  classification and connection pinning. Its header notes two other copies of
  the address ranges; the SQL guard should share the classifier, not add a
  fourth.
- `packages/jobs/src/lib/handlers/migrationPrepareHandler.ts` — claim with
  heartbeat and stale takeover (`preparationClaim.ts`), `CLAIMABLE_STATES`,
  failure/reject writers. `migration_pull` should mirror the claim pattern.
- `packages/jobs/src/lib/migrations/sourceTypes.ts` — the source type
  vocabulary shared by dialog, endpoint and worker. The puller registry keys
  off it.
- `packages/jobs/src/lib/migrations/migrationSourceFiles.ts` — streaming
  storage → disk. The storage sink is its mirror image.
- `server/src/app/api/migrations/jobs/route.ts` + `migrationJobCreation` — job
  creation from file ids; gains the connection branch.
- Tenant secret provider (`getTenantSecret` / `setTenantSecret` /
  `deleteTenantSecret`), already reachable from the worker.

## Design notes

- **Why files, not rows.** A puller could feed the connector rows directly and
  skip storage. It does not, because stored files make conversion retries free,
  keep evidence of what the source returned, and keep one conversion path.
- **Why not put credentials in the job payload.** Temporal stores workflow and
  activity inputs in history, which is retained and readable by operators of
  the Temporal cluster.
- **Why the check is not a separate button.** A browser-triggered test would run
  from the web pod; the pull runs from the worker. The two can have different
  egress, and a test that passes where the pull fails is worse than no test.
- **Connectors stay pure.** `docs/reference/amp/connectors.md` states a
  connector never holds credentials or touches the network. Pullers live in a
  separate package for that reason.

## Deployment facts to check before each phase

- The production worker was missing its storage provider settings on the first
  real conversion (`STORAGE_DEFAULT_PROVIDER`, `EDITION`); fixed in the config
  repo on 2026-12-10. Treat worker configuration as part of acceptance.
- Worker deploys go through the `temporal-worker-ci-cd` workflow and the chart
  in the config repo. The standalone `temporal-worker-deploy` template installs
  a different chart and must not be used.
- Unknown: whether worker egress leaves from stable addresses (open question 3)
  and whether outbound TCP to arbitrary ports is permitted at all.
- Unknown: TDS 8.0 strict support in the Node SQL Server driver version we
  would ship. Verify with a container before C05.

## Related defects not fixed by this plan

- Conversion of very large exports fails with `Invalid string length`
  (`canonicalContentSha256` joins every row into one string). A full-size
  ConnectWise pull will hit it. Belongs with the background-conversion plan.
- Contacts without an email are skipped by the converter. A pull does not
  change that; it will be more visible because nothing was hand-filtered.
- The migration UI's error mapping matches on server error messages, which
  production builds mask. PR #4724 made the masked case legible; the pull API
  should return codes, as the upload API does, and not repeat the pattern.
