# Scratchpad: align fresh Citus installs with production

## How this was found (2026-12-15)

`ampMigrationPipeline.integration.test.ts` was run on the Citus CI runner. One
test failed: discarding a draft price book runs

```sql
delete from service_catalog as sc
 where sc.tenant = $1 and sc.service_id in (...) and sc.is_active = $4
   and not exists (select 1 from contract_line_services as cls
                    where cls.tenant = sc.tenant and cls.service_id = sc.service_id)
```

and Citus answered `relation contract_line_services is not distributed`. In
production the table is distributed and colocated with `service_catalog`, and
`EXPLAIN` of the same delete there plans as one task.

`server/migrations/20251008000001_rename_billing_to_contracts.cjs` creates
`contract_line_services` (and the other contract tables it lists in
`state.createdTables`) without distributing them. The repo has no separate
directory of Citus-only migrations, so production's distribution of these
tables is not reproducible from the chain.

## Reproduce the comparison

Fresh database, the same recipe as `citus-migration-smoke.yml`:

```bash
docker run -d --name alga-citus-drift -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=citus_test -e POSTGRES_DB=postgres -p 5433:5432 citusdata/citus:12.1
docker exec alga-citus-drift psql -U postgres -c "CREATE DATABASE server;" \
  -c "CREATE ROLE app_user WITH LOGIN PASSWORD 'citus_test';"
docker exec alga-citus-drift psql -U postgres -d server -c "CREATE EXTENSION citus;" \
  -c "ALTER DATABASE server SET citus.shard_count = 4;"
# copy server/migrations/*.cjs + utils and ee/server/migrations/*.cjs + utils into
# server/combined-migrations, write server/knexfile-combined.cjs as the workflow does, then from server/:
DB_HOST=localhost DB_PORT=5433 DB_USER_ADMIN=postgres DB_PASSWORD_ADMIN=citus_test \
  DB_NAME_SERVER=server npx knex migrate:latest --knexfile knexfile-combined.cjs --env migration
```

1,535 migrations ran in one batch. On Apple silicon the image is emulated and
slow; CI runs the chain in about 1.5 minutes.

Both sides, read-only:

```sql
-- Citus-managed tables
select table_name::text, citus_table_type, coalesce(distribution_column, '')
  from citus_tables order by 1;

-- plain tables Citus does not know about
select c.relname
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relkind in ('r', 'p')
   and not exists (select 1 from pg_dist_partition p where p.logicalrelid = c.oid)
 order by 1;
```

Results:

| | Production | Fresh |
| --- | --- | --- |
| distributed | 553 | 456 |
| reference | 28 | 17 |
| citus local | 2 | 2 |
| plain | 132 | 238 |

- Distributed in production, plain on fresh: 98 (all have a `tenant` column).
- Reference in production, plain on fresh: 11.
- Distributed on fresh, plain in production: `google_email_provider_config`,
  `microsoft_email_provider_config`, `service_catalog_mode_defaults`.
- Distributed in production, absent on fresh: `tenant_payment_terms`, `vectors`.
  `vectors` needs pgvector, which the Citus image lacks. `tenant_payment_terms`
  was not looked into: find out whether the chain still creates it.
- All production distributed tables share one colocation group.

## The conversion experiment

On the fresh database, each table was tried with

```sql
select create_reference_table('public.<t>');
select create_distributed_table('public.<t>', 'tenant', colocate_with => 'tenants');
```

one statement at a time, the distributed ones in three passes so that parents
could convert before children.

- 82 of the 98 converted unchanged; 16 did not (PRD, "Tables that need a change first").
- Of the 11 reference tables, 7 converted. `tenant_companies` and
  `time_period_settings` refused with "foreign keys from reference tables and
  local tables to distributed tables are not supported".
  `standard_service_types` and `system_interaction_types` did not convert and
  the reason was not captured cleanly; the tables that reference them
  (`service_types`, `interaction_types`) then refused for that reason.
- The experiment was statement-at-a-time, not the helper's single transaction
  with `citus.multi_shard_modify_mode = sequential`. Expect differences.

Refusal messages seen:

- `cannot distribute relation "<t>" because it has triggers`
- `cannot create constraint on "<t>"` / "Distributed relations cannot have
  UNIQUE, EXCLUDE, or PRIMARY KEY constraints that do not include the partition column"
- `referenced table "<t>" must be a distributed table or a reference table`
- `cannot create foreign key constraint since foreign keys from reference
  tables and local tables to distributed tables are not supported`

## Production facts checked

- Triggers: none on `contract_line_services`,
  `contract_line_service_fixed_config`, `contract_line_service_rate_tiers`,
  `contract_line_service_usage_config`, `interactions`, `usage_tracking`.
  A fresh chain has `billing_semantics_mutation` on five of them and
  `validate_interaction_type_trigger` on `interactions`.
- Primary and unique keys: `contract_templates (tenant, template_id)`,
  `quote_document_template_assignments (tenant, assignment_id)`,
  `tax_components (tenant, tax_component_id)`, `time_entries (tenant, entry_id)`,
  and nothing else on those four. A fresh chain adds
  `contract_templates_template_id_unique`, `time_entries_entry_id_unique`, and
  has `quote_document_template_assignments_pkey (assignment_id)`.
- `citus.enable_unsafe_triggers` is off.
- Not compared: foreign keys, non-unique indexes, defaults, check constraints.

## Before merge: production must have nothing pending

Run on the production coordinator, with the migration's table list substituted:

```sql
select t
  from unnest(array['<table>', ...]) as t
 where not exists (select 1 from pg_dist_partition p where p.logicalrelid = t::regclass);
```

It must return no rows. Any row is a table the migration would distribute
during the deploy.

## Files to read first

- `server/migrations/utils/citusDistribution.cjs`: `distributeLocalTenantTables`,
  `repairOrphanedReferences`, `supportsTriggers`, `isFkCompatible`.
- `server/migrations/20261115120500_distribute_notification_tables.cjs`: the
  model migration.
- `server/migrations/20251008000001_rename_billing_to_contracts.cjs`: creates
  the contract tables undistributed; skips some constraints on Citus "to be
  applied post-distribution".
- `server/migrations/20260904130000_billing_semantics_lock.cjs`: the
  `billing_semantics_mutation` trigger.
- `.github/workflows/citus-migration-smoke.yml`: the Citus job; its
  "Assert tables were distributed" step is the spot check to replace.
- `scripts/lib/citus-runtime-inventory.mjs` and
  `scripts/run-citus-runtime-tests.mjs`: the tests that run on Citus.
- `server/test-utils/dbConfig.ts`: `bootstrapSchema`; template cloning is off
  for Citus, so each test file rebuilds its database from the chain.
- `scripts/guard-citus-sql.mjs`: the static check for statements Citus refuses.

## Gotchas

- `create_distributed_table` leaves the pre-existing rows in the coordinator
  parent heap. They are invisible to queries and still break a later unique
  index build. Check `pg_relation_size('<table>'::regclass)`; do not trust
  `SELECT ... FROM ONLY`.
- A unique index or constraint on a distributed table must include `tenant`.
- Errors raised on a shard carry a `_<shardid>` suffix on relation and
  constraint names; errors on the coordinator do not.
- `create_distributed_table` cannot run inside the migration batch transaction.
- Production's settings differ from a default container: it allows repartition
  joins, the test container did not. A join the test database refuses for that
  reason is slow in production, not broken.

## Timings

Citus job on the CI runner: about 22 minutes with 14 test files, about 31 with
five AMP files added and Node 22, limit 45. The pipeline file ran about 3
minutes.

## Local implementation checks

The repository contains the 2026-12-15 comparison and its deltas. The raw
production export was unavailable. Applying those deltas to the combined
1,540-migration baseline gives the recorded 553 distributed, 28 reference
and 134 local tables (132 plain plus two managed). The current baseline
already distributes `tenant_payment_terms` via 20261214160000. Only `vectors`
is absent without pgvector. The three reverse cases remain explicit in the
manifest. No production connection was used. Production FK absence is
inferred from the recorded table types and Citus restrictions. A direct FK
inventory and the pre-merge pending-table check remain unverified.

On Citus 12.1 both SET NULL keys pulled their local referrers into the FK
graph and failed on distributed parents. The two reference tables with
outgoing keys had three incompatible FKs in total. The remaining unique
index on `tax_components` backed a key from tenantless
`composite_tax_mappings`. Dropping the billing trigger exposed a second
blocker on `usage_tracking`, the single-column unique key on `usage_id`.
Both invoice detail FKs now use their parents' tenant-leading PKs.

- Fresh combined chain, 1,543 migrations and four shards per tenant table.
  The checker reported zero differences across 714 tables, including 555
  distributed and 28 reference tables. Deleting the three new migration
  records and rerunning kept the same 2,250 shard IDs. Omitting
  `workstation_assets` in a disposable migration copy produced one
  difference and exit 1.
- The seeded upgrade preserved the three rows and a linked local marketing
  engagement, cleared the missing service reference and emptied the three
  parent heaps. The trigger replay and local-referrer guard passed. The
  pinned PostgreSQL/pgvector image retained all six triggers and the
  single-column unique indexes on both CE and combined chains.
- Runtime fixture change: the invoice ownership test must allow either
  tenant-scoped FK to reject the row and expect a shard suffix. All 86
  tests in the previous 14 files passed across local runs. To reduce
  emulation time, repeated full-chain setups used copies of the disposable
  pre-alignment database, then applied the new migrations. PDF rendering
  used a network-isolated headless Chromium container.
- Application SQL change: Citus refused CURRENT_TIMESTAMP in both staged
  price upserts on a distributed table. Using EXCLUDED.created_at preserves
  the insert default. AMP also needs a direct DB endpoint for the advisory
  lock and Node 22 for node:sqlite. The full AMP file passed 113 tests in
  245.30 seconds locally, including its fresh combined database build.
- T008 is wired into the runtime inventory. The hosted result and duration
  belong to the CI stage and were not observed here. Prior timings above
  leave room under 45 minutes, so the job remains unsplit.

## Review follow-up

- The updated Citus 12.1 combined chain applied 1,543 migrations. All 714
  public tables matched, including distributed `tenant_payment_terms`.
  Replaying the three migrations preserved all 2,250 shard IDs. The seeded
  test interrupted cleanup after distribution and verified that all 82
  tables were still pending on retry. After the local children moved, the
  time sheet, period and quote template heaps were empty. The pinned
  PostgreSQL image retained the six triggers and four unique indexes.
- The interaction model checks the system and tenant type tables before
  writing. Usage deletion now takes the tenant billing lock before reading.
  Mapping writers and component deletion hold conflicting row locks so
  deletion can check committed mappings before removing components.
- Two application statements failed on the new shape. Citus refused
  correlated reads from local mappings to distributed rates, and mutations
  of reference thresholds that read distributed rates. Parent ID subqueries
  and separate ownership checks resolved these failures. All 24 tests in
  the tax suite passed on both backends. The Citus run reused the disposable
  combined database after replay. The runtime inventory now includes that
  suite as well as AMP, the migration tests and all 14 original suites.
- T008 remains pending until the hosted job result and duration are known.
  The production export, FK inventory and pending-table query remain
  unverified. No production connection was made.

## Review of remaining writers and the merged inventory

- The workflow, web and REST paths now share the system and tenant interaction
  type lookup. REST returns `details.reason = INVALID_INTERACTION_TYPE`.
  The mobile log dialog translates that reason. The tax-rate deletion dialog
  uses the localized action error when a concurrent mapping prevents deletion.
- The web and REST membership paths acquire the same tenant billing lock as
  invoice generation. Configuration creation also acquires it for direct
  callers. In an isolated Citus 12.1 fixture a second transaction for the
  same tenant timed out on that lock. A different tenant and a nested
  configuration transaction could acquire their locks. The original tenant
  could acquire the lock again after rollback.
- The same fixture verified that tenant-company mutations reject foreign
  clients, a removed membership cannot replace the current default, and
  restoring a membership allows it to become the default. The picker allows
  inactive clients. Ownership follows the original composite key, and the
  membership itself must have a null `deleted_at` to become the default.
- The merged runtime inventory contains all 19 files from main plus the AMP
  pipeline, tax and shape suites. The runner, discovery, aggregate gate and
  SQL guard tests passed locally. Main's staged price timestamp fix is used.
  T008 and the decision on splitting the job await the hosted duration for
  these 22 files. No production inventory or hosted run was accessed.
- The merged seeded Citus 12.1 test applied the first 1,541 migrations,
  then exercised all three alignment migrations. A legacy invoice link to
  another tenant's time entry failed with SQLSTATE 23503. Both rows stayed
  unchanged. Removing that test link allowed the upgrade and orphan repair
  to complete. The checker reported both extra fixture tables and exited 1.
  After their removal all 714 tables matched, including distributed
  `tenant_payment_terms`. Knex replayed the three migrations, bringing the
  total to 1,544 with the same 2,250 shard IDs and zero differences.

## Review of invoice reversal and interaction writes

- Invoice deletion takes the billing lock before locking any invoice or
  usage row, including when the invoice has no recurring periods. The
  regression test verifies that lock failure stops the transaction before
  it reads the invoice.
- On a disposable Citus 12.1.6 database with two colocated shards, a writer
  held a shared lock on a tenant interaction type. The delete action waited
  for the writer to commit and returned `DEPENDENCIES_EXIST`. In the reverse
  order, validation waited for deletion to commit and rejected the missing
  type. The container was removed.
- The feed component test covers a missing title, a missing type name and
  both missing together. An empty search retains all three rows.
- F024 and T008 remain pending until the hosted run measures the 22 suites
  against the 45-minute limit.

## Review of local keys, retries and default companies

- The combined Citus 12.1 chain reached 1,544 migrations. All 714 tables
  matched the manifest, including distributed `tenant_payment_terms`.
  Replaying the three migrations preserved all 2,250 shard IDs.
- The seeded upgrade now exercises local import jobs and template services.
  Twelve local foreign keys block cleanup of the job, association, contract
  template, template line and interaction heaps. The migration restores
  their catalog definitions before commit. The test compared the definitions,
  checked the local and routed rows, and found all 98 distributed heaps empty.
  The plain PostgreSQL chain retained all six triggers and four indexes.
- Migration lint against origin/main reported zero violations, unresolved
  statements or stale annotations. The checker tests and Citus SQL guard passed.
- The AMP retry test passed on Citus and PostgreSQL. A deleted interaction
  kind produced a failed outcome without creating an interaction or mapping.
  Workflow Run Studio translates the invalid type reason in all 12 locales.
- A two-connection Citus check exercised both orders of assignment and
  deletion. The waiting delete saw the committed default and refused it.
  When deletion held the lock, assignment timed out and the delete removed
  the soft-deleted membership. The client was absent after commit.
- F001, F008 and F020 remain open for evidence. The repository has the
  comparison deltas but lacks the production export and FK inventory.
  The manifest reconstruction and inferred FK differences cannot establish
  unrecorded production drift. No production queries were run. F024 and
  T008 still depend on the hosted job duration.

## December 16 review follow-up

- Reproduced the missing cascade on disposable single-node Citus 12.1.6.
  After distributing a parent, cleaning its heap and restoring a local
  child's cascading key, a routed parent delete left the child in place.
  The manifest keeps those children local. Application deletes now handle
  their lifecycle in the same transaction. Direct SQL bypasses this work.
- Before the upgrade, both import-job keys had NO ACTION on Citus. The
  association key has SET NULL on PostgreSQL. The application checks for
  surviving references after deletion so the native PostgreSQL action
  runs first. The seeded Citus upgrade verified rollback for both keys.
  It also verified refusal for a line with a service, removal of one
  line's pool, members and prices while keeping the other line, whole
  template and price-set cleanup, and removal of an interaction's
  engagement. All 98 coordinator heaps were empty after conversion.
- On Citus and PostgreSQL, two transactions held a live editor line and
  its same-ID template concurrently. They saved different quantities.
  After live membership removal a create-only user still could not edit
  the existing template membership. All nine membership tests passed.
- The AMP retry stored INTERACTION_TYPE_MISSING on Citus and PostgreSQL.
  The message test verified German rendering and all twelve catalogs.
  A targeted TypeScript check found the same five diagnostics in the AMP
  test as at a1620323ab, outside the changed assertion.
- The combined Citus chain applied 1,544 migrations. The checker reported
  zero differences across 714 tables before and after replay, with all
  2,250 shard IDs unchanged and tenant_payment_terms distributed.
  PostgreSQL 16 and PostgreSQL 15 with pgvector 0.8.7 both retained the
  six triggers and four unique indexes.
- F001, F008 and F020 still lack the production snapshot and key inventory.
  The production pre-merge query remains an operator action. F024 and T008
  await hosted CI timing. No production or hosted CI access was used.

## December 16 follow-up on committed snapshots and main

- Merged local origin/main at 687f6d61f9. The combined chain now includes
  the two task image tables and the two AlgaPay authorization and approval
  tables. All four are distributed and declared in the manifest.
- Disposable Citus 12.1.6 applied 1,549 migrations with four shards per
  tenant table. Replaying the three alignment migrations preserved all
  2,266 shard IDs. The checker matched all 718 tables, including distributed
  tenant_payment_terms. The seeded upgrade passed, and PostgreSQL 16 kept
  the six triggers and four unique indexes.
- A committed snapshot now exercises the full live editor load, line text
  change and membership addition. Another snapshot copies both live IDs.
  Deleting it preserves the live line, membership, defaults, configuration
  and fixed pricing. The suite records SQL order for ordinary line edits
  and association changes. Both take the billing lock before FOR UPDATE.
- The initial Citus membership setup timed out truncating shards for the
  development seeds. The suite creates its own tenants and now skips those
  seeds. Its 12 cases passed on PostgreSQL and on both fresh and replayed
  Citus schemas. The fresh Citus run took 179 seconds including setup.
  Both Citus databases matched the manifest after these tests.
- The AMP deleted-type retry passed on both migrated fixtures. The message
  tests covered all 12 catalogs. The billing and REST selections passed
  179 and 80 tests respectively. Migration lint and the SQL guard passed.
- Main supplies the two-job matrix for F024. The runner test confirmed
  that the two selections together cover all 22 files exactly once. T008
  still needs hosted results and duration. F001, F008 and F020 still lack
  the original production export and foreign key inventory. No production
  queries were run.
- Targeted TypeScript diagnostics matched the merged baseline. The REST
  cadence test already had TS2345 on its permission mock and TS2551 on
  contract_lines. No new diagnostics appeared in the changed files.

## December 16 follow-up on authorization and wizard deletion

- Two transactions reproduced the attachment ordering on Citus 12.1.6
  and PostgreSQL 16. The editor reached the tenant lock before the
  attachment committed. It then saw the out-of-scope client and wrote
  neither membership nor configuration. The draft wizard took the same
  lock before its first delete. Hourly edits completed in one transaction.
- Template deletion locks the tenant before the template. An ID match and
  is_template alone cannot establish ownership because the flag defaults
  to true. The wizard uses one creation timestamp for the header and
  original service rows. Cleanup requires that evidence, a detached custom
  template row and no live use. A template whose original members have
  all been replaced may retain an ambiguous backing row. The mixed fixture
  preserved an independent source and a row with live services and removed
  the unused backing rows.
- The prepaid block missing-rate test exposed application SQL that Citus
  refused. A correlated price-book filter on the nullable side of a left
  join failed even with tenant equality. The wizard now checks published
  prices directly against the catalog it already loaded.
- Both disposable databases applied 1,549 combined migrations. Citus
  matched 718 tables including distributed tenant_payment_terms. PostgreSQL
  retained six triggers and four unique indexes. On each backend 14
  membership and 28 wizard and quick-add cases passed. The final membership
  rerun reused the migrated fixtures. The 207 focused unit cases, three
  Node checks and SQL guard passed. Targeted TypeScript diagnostics matched
  709f4d9506, with 12 existing diagnostics in draftContractForResumeActions
  and upsertBucketConfiguration.successContract.
- F001, F008 and F020 still need the original production table export and
  foreign key inventory. T008 needs hosted CI results and timing. Production
  and hosted CI were outside this review round.

## December 16 follow-up on deletion order, attachment and line ownership

- Merged origin/main at eb9ed5b908. Its AlgaPay posting migration creates
  and distributes four tables. The manifest now declares them.
- Contract deletion locked assignments before the tenant billing lock. It
  now takes the billing lock first, before the invoice check. A draft save
  that holds the lock can replace the assignment while deletion waits.
- Attachment authorized the destination client before it waited for the
  lock. The same order existed in the contract editor, custom lines, preset
  copies, generic line creation, REST and the client line actions. Each now
  locks before authorizing. Two-connection tests change the owner during
  the wait and confirm that both attachment actions refuse it.
- Wizard backing lines now carry the template's created_at. Replacing every
  service leaves that stamp intact. Templates from before the stamp need an
  original member, a prepaid block row from the same transaction, or a
  wizard-generated name on a line created within five seconds of the
  template. With the old rule restored, both replacement tests fail.
- One older case stays ambiguous. A prepaid line with a custom name that
  has lost every original service and its block row is kept, and REST can
  list it after the template is deleted.
- Deleting one template line through the contract API now applies the same
  cleanup, so its backing line does not surface either.
- The combined chain applied 1,550 migrations on disposable Citus 12.1.
  The checker matched 722 tables before and after replaying the three
  alignment migrations, with the same 2,282 shard IDs. tenant_payment_terms
  is distributed. The seeded upgrade and all 114 AMP tests passed on Citus.
  The plain PostgreSQL 16 chain kept its triggers and unique keys. The 17
  membership and 13 wizard cases passed on both databases.
- The membership and AMP suites exceeded their own 180-second setup limit
  locally, where the Citus image runs under emulation. They passed from
  temporary copies with a longer limit. Hosted timing for T008 will show
  whether native runners need the same change.
- F001, F008 and F020 still lack the original production table export and
  foreign key inventory. T008 still needs hosted results and duration. No
  production or hosted CI access was used.

## December 17 follow-up on import links

- The December 16 reference checks were wrong for two actions. The Citus
  copy of the association key shows NO ACTION, but PostgreSQL clears the
  reference. Detaching or deleting an import's source document now clears
  its import references in the same transaction.
- Clear job history now keeps jobs linked to an import. Clearing the link
  instead would let a processed import be approved again, because
  importActions refuses approval only while job_id is set. PostgreSQL
  already refused to delete these jobs, so its clear works now too.
- importJobReferences.integration.test.ts runs the real actions. It passed
  on PostgreSQL 16 and Citus 12.1. Against b97edec97e all three cases
  failed on Citus with the two reported key errors. The Citus job now
  includes this file.
- The merged tree applied 1,554 combined migrations on both databases. The
  checker matched 722 tables before and after a replay that included the
  three alignment migrations, with the same 2,282 shard IDs. The pagination
  index from 20261128120000 survives the distribution of interactions.
  tenant_payment_terms is distributed.
- On Citus the seeded upgrade, default tax rate, invoice ticket, membership
  lock and AMP suites passed, 158 tests in total. The other inventory files
  were not run locally at this revision.
- F001, F008 and F020 still lack the original production table export and
  foreign key inventory. T008 still needs hosted results and duration. No
  production or hosted CI access was used.

## December 17 pre-merge production query: done

The user approved the pending-tables query. The orchestrator reported that it
ran read-only on the production Citus coordinator on 2026-12-17 (Citus 12.1-1,
database `server`, 583 rows in `pg_dist_partition`). It checked all 109 tables
from the three migrations and returned no rows, so nothing is pending in
production. The implementation session did not connect to production.

F001, F008 and F020 stay open. They need the full production table export and
foreign key inventory, which this query does not provide.

## December 17 billing lock inventory

Scope: every path that writes contract lines, their configuration, contract
membership or usage. Writers were found by parsing the tracked TypeScript and
JavaScript for writes to `contract_lines`, `contract_line_*`, `contracts`,
`client_contracts` and `usage_tracking`, then following their callers.

"Lock first" means `lockTenantBilling` runs before the first read that a
decision depends on. "Scope after" means the client scope check runs after the
lock. "None" means the path has no client scope check. Role permission checks
(`hasPermission`) do not read contract data and may run first.

Why fresh Citus matters here: origin/main leaves five billing tables local, so
their triggers take the lock at the first write. This branch distributes them
and drops the triggers, as in production. A writer of those five tables that
relied on the trigger has no lock on a fresh Citus install unless it calls
`lockTenantBilling`. The tables are `contract_line_services`,
`contract_line_service_fixed_config`, `contract_line_service_rate_tiers`,
`contract_line_service_usage_config` and `usage_tracking`.

### Fixed in this round

| Path | Before | Now |
| --- | --- | --- |
| REST `assignPlanToClient` | no lock, no scope check | lock first, scope after |
| Web `updateContractLineFixedConfig`, `upsertContractLineTerms` | type checked before lock | lock first, scope none |
| Web `updateClientContractLine`, `editClientContractLine`, `removeClientContractLine` | invoiced-through check outside the transaction | lock first. Scope after, only when cadence changes |
| Web `addClientContractLine` | lock after reading the template | lock first, scope after |
| Web `deleteContractLine` | attachment check in an earlier transaction | lock first, one transaction, scope none |
| Web `createConfiguration` | authoring check before lock | lock first, scope none |
| Web recurring unit price revision | item kind read before lock | lock first, scope after |
| REST contract line `delete` | template check before lock | lock first, scope none |
| REST `copyPlan` with services | **waited on its own lock** | one transaction, lock first, scope after |
| `assignContractLineToUnresolvedItem`, `acknowledgeCatalogPricing` | only the `usage_tracking` trigger | lock first, scope none |
| Invoice preview and generation, attribution step | wrote usage before lock | lock first |
| Client deletion: web, REST, workflow | **client row locked before billing** | lock before the client row |

Two of these were regressions from this branch:

- `copyPlan` held the billing lock and called `addServiceToPlan`, which opened a
  second connection and waited for the same lock. Neither transaction could
  finish, so the tenant's billing writes were blocked too. On origin/main the
  second connection could not see the new line and returned an error. The
  service copy now joins the same transaction, so it works.
- Client deletion locked the client row in `releaseClientMemberships`, then
  deleted `client_contracts`, whose PostgreSQL trigger takes the billing lock.
  Usage and invoice writes take them in the other order. A direct SQL run on
  PostgreSQL 15 gave 40P01 with the branch's order and no error with the new one.

### Already correct

| Path | Lock first | Scope |
| --- | --- | --- |
| Contract wizard save, quick add, draft resume save | yes | quick add checks scope before the lock, as on origin/main |
| `saveContractLineEdit`, `updateContractLine`, `createContractLine` with a contract | yes | after |
| `addContractLine` (both actions), `createCustomContractLine`, preset copy | yes | after |
| `removeContractLine` (both actions) | yes | none |
| `updateContractLineAssociation` (contract actions) | yes | after |
| `updateContractLineRate` | yes | client-portal owner check only |
| Add service, `applyContractLineServiceMembershipChanges`, `updateContractLineService` | yes | after |
| `removeServiceFromContractLine` | yes | none |
| `updateConfiguration`, `rebindConfiguration`, hourly and other service configuration upserts | yes | after |
| `setUsageMeasurementMode` | yes | after |
| `upsertBucketOverlay` | yes | none |
| `assignContractLineBillingProfile` | yes | not reviewed beyond the lock |
| Usage create, update, delete. Period totals | yes | not reviewed beyond the lock |
| REST `update`, `updatePlan` | yes | after, only when cadence changes |
| REST `upsertFixedPlanConfig`, `setPlanActivation`, `unassignPlanFromClient`, `removeContractLine` | yes | none |
| REST `addServiceToPlan`, `updatePlanService`, `addContractLine` | yes | after |
| Contract deletion (web, REST), template deletion | yes | not reviewed beyond the lock |
| Renewal draft, activation and queue actions, rate review, `clientMergeEngine`, invoice deletion | yes | not reviewed beyond the lock |
| Auto-renewal job (`runAutoRenewalExtensionPass`) | candidates are read first, the update runs under the lock | background job |

Template lines live in separate tables. Several paths read
`contract_template_lines` before the lock to choose the live or template
branch. That choice does not change while a transaction waits.

### Not changed

- `applyContractToClient` still has no production caller.
- Quote conversion (`insertQuoteContractLines`, web, REST and workflow) has no
  explicit lock. On fresh Citus it loses the trigger lock too. It inserts only
  new rows under a new draft contract that no other transaction can see, so
  losing the lock does not expose anything. It can use the explicit lock when
  the paths below are changed.
- The template wizard writes detached template lines that no invoice run reads.
- Tenant deletion removes all rows for a closed tenant.

## For a separate card

These behave the same on origin/main. On PostgreSQL their triggers take the
lock at the first write, after the reads below. On Citus nothing takes it.

| Path | File and line | Scenario |
| --- | --- | --- |
| REST `removeServiceFromPlan` | `server/src/lib/api/services/ContractLineService.ts:995` | The configuration is chosen before `deleteConfiguration` locks, and no client scope is checked. |
| Web `deleteConfiguration` | `packages/billing/src/actions/contractLineServiceConfigurationActions.ts:304` | The authoring check runs before the lock. |
| Bucket pool edits | `packages/billing/src/actions/bucketPoolActions.ts:237-510` | An invoice run can read a pool while its allowance or members change. |
| `deleteBucketOverlay` | `packages/billing/src/actions/bucketOverlayActions.ts:329` | Same as bucket pools. |
| Prepaid block upsert, removal and manual issue | `packages/billing/src/actions/prepaidBlockActions.ts:63`, `:85`, `:387` | A block can change or be issued during an invoice run. |
| Automatic replenishment | `server/src/lib/eventBus/subscribers/prepaidAutoReplenishment.ts:134` | Checks for an open issuance, then inserts one without the lock. |
| Contract discounts | `packages/billing/src/actions/discountActions.ts:324`, `:347`, `:428`, `:516` | A discount can change between an invoice's calculation and its save. |
| `assignContractBillingProfile` | `packages/billing/src/actions/billingProfileActions.ts:62` | A contract can move to another profile during an invoice run. |
| Assignment create and update | `shared/billingClients/clientContracts.ts:714`, `:854` | Dates or currency checks can use rows that a concurrent change replaces. |
| `deactivateClientContract` | `packages/clients/src/models/clientContract.ts:355` | An assignment can end while an invoice run bills it. |
| REST contract create, assignment delete | `server/src/lib/api/services/ContractLineService.ts:1289`, `:1716` | Assignment checks run before any lock. |
| REST single and bulk line create | `server/src/lib/api/services/ContractLineService.ts:507`, `:2543` | No lock. The new lines belong to no contract, so the risk is low. |
| REST `createFromTemplate` | `server/src/lib/api/services/ContractLineService.ts:2396` | Reads `plan_templates`, which no migration creates, so the endpoint fails. |
| Billing cycle changes | `shared/billingClients/applyClientCadenceChange.ts:60` | The old cycle is read before the first lock. |
| Prepaid replenishment override | `shared/billingClients/prepaidBalanceAlertSettings.ts:230` | Updates an assignment without the lock. |
| Renewal ticket retry and queue job | `packages/billing/src/actions/renewalsQueueActions.ts:1724`, `packages/jobs/src/lib/handlers/processRenewalQueueHandler.ts:470` | Update `client_contracts` without the lock. |
| Expired contract status | `packages/billing/src/models/contract.ts:598`, `shared/billingClients/contracts.ts:4` | Update contract status without the lock. |
| Default contract creation | `shared/billingClients/defaultContract.ts:99`, `:134` | Creates a contract and assignment without the lock. |
| Appliance license contracts | `ee/temporal-workflows/src/activities/appliance-license-activities.ts:115`, `:329` | Read then write on separate connections, with no transaction. |

Other older problems found while doing this:

- `updateClientContractLine`, `editClientContractLine` and
  `removeClientContractLine` cannot succeed. `getLatestAuthoritativeRecurringPeriodEndDate`
  (`packages/clients/src/actions/clientContractLineActions.ts:251`) compares a
  UUID column with the composite `contract-<assignment>-<line>` value, so
  PostgreSQL returns 22P02. No UI calls them, and the unit tests only use mocks.
- The paths marked "scope none" let a user limited to some clients change
  another client's contract lines. Scope checks are a separate change.

## December 17 validation of this round

- The fresh combined chain applied 1,554 migrations on Citus 12.1. The checker
  matched 722 tables with 0 differences, before and after the tests.
- `contractLineServiceMembershipAuthz` passed all 22 cases on PostgreSQL 15 and
  Citus 12.1. Five are new. Four of them cover copying with services, the owner
  change during assignment, terms, fixed pricing and line deletion, and the
  unresolved usage item. These failed against bf7a991880. The fifth covers
  client deletion and hung against bf7a991880, because the trigger lock is
  invisible to the test's wait detection. The SQL run above shows the deadlock.
- `assignPlanToClient` now reaches a scope check, so its two entries were
  removed from the read-authorization exemption list.
- Not run this round: the other files in the Citus inventory and the seeded
  upgrade. No migration, manifest or checker file changed. T008 still needs
  hosted results and duration.

## December 17 tenant rollback on distributed roles

The Citus CI step "Run tenant creation and product upgrade behavior on migrated
Citus" failed on this branch. `rollbackTenantInDB` did not delete `permissions`,
`role_permissions` or `roles`. origin/main leaves those tables local on a fresh
Citus, so their tenant keys did not block the delete. This branch distributes
them and the keys are enforced, as they already were on PostgreSQL. The rollback
now deletes all three. The layout did not change.

- The full `temporal-database` suite passes on Citus 12.1 and PostgreSQL 15:
  8 files, 30 tests each.
- Without the fix, the tenant creation test and the new AlgaDesk rollback test
  both fail on both databases.
- The workflow does not roll back by itself after the tenant row exists. An
  operator starts the rollback from Temporal.

For a separate card, same on origin/main: `rollbackTenantInDB`
(`ee/temporal-workflows/src/db/tenant-operations.ts:701`) cannot remove a PSA
tenant after its onboarding seeds have run. It does not delete the seeded
`statuses`, `boards`, project templates and similar rows, whose tenant keys were
enforced before this branch. The tenant creation test deletes them itself. An
AlgaDesk tenant has none of these seeds, so its rollback completes.

## December 17 REST contract line copy

On origin/main, copying a line with services failed and created nothing. After the
billing-lock fix the copy succeeded but dropped usage settings, tiers and the
included allowance. `copyPlan` now uses the clone that renewal drafts use
(`copyContractLineServices` in `contractLineRepository.ts`).

- Tests compare every stored pricing row of the source and the copy for usage with
  tiers and an allowance, hourly, prepaid block, fixed bundle, fixed per unit and
  the legacy bucket service type.
- Dated prices and the line's own pricing schedules are copied with their dates. A
  mid-period true-up is not copied, because it settles the source line.
- `modify_rates` applies to every stored price on the copy, tiers included. Prices
  that follow the catalog and zero rates do not change. A change that would bring a
  rate to zero or less returns 400 and creates nothing. With `copy_services: false`
  it is ignored, as on origin/main.

For a separate card: copy contract lines with usage, tiers, hourly rates and
allowances. The stored pricing is copied here. Still open:

- Line discounts (`contract_line_discounts`) are not copied, as on origin/main.
- `modify_rates` does not change prices that follow the catalog, or pricing
  schedules that cover the whole contract.
- No invoice was generated from a copied line. The tests compare stored rows.
- The 400 message for `modify_rates` is English only, like other REST messages.
