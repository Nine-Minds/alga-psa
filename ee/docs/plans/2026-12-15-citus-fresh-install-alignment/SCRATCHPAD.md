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
