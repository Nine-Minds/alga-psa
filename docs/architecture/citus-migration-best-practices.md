# CitusDB Migration Best Practices

This document outlines best practices for writing database migrations that work correctly with both standard PostgreSQL and CitusDB (distributed PostgreSQL).

## Key Differences with CitusDB

CitusDB distributes tables across multiple worker nodes (shards). This creates unique challenges for migrations:

1. **Distributed Data**: Table data is split across multiple physical tables (shards)
2. **Coordinator vs Workers**: The coordinator node has metadata, workers have actual data
3. **Query Routing**: Some queries run on coordinator, some on workers, some on both
4. **Schema Changes**: DDL operations may need to be applied to both coordinator and shards

## No Separate Citus Migrations Folder

**There is no `ee/server/migrations/citus/` folder, and there must never be one again.** A folder like that existed for over a year (33 files, incl. a README and shell scripts) and was deleted in 2026-07 because nothing in the migration runner, CI, or deploy tooling ever executed it — every "fix" and every table distribution it claimed to perform was a no-op everywhere, including production. Production tables that needed distribution ended up distributed only via manual out-of-band DDL, discovered piecemeal, well after the fact.

Citus distribution — including the "must run outside a transaction" requirement — belongs **inline in the same CE migration that creates the table** (or a later CE migration touching that table), guarded so it's a no-op on plain PostgreSQL and on already-distributed tables. Use the shared helper `server/migrations/utils/citusDistribution.cjs` (`ensureTenantDistribution`) and set `exports.config = { transaction: false }` on that migration. See `server/migrations/20260626100100_create_inventory_stock.cjs` or `server/migrations/20260719100000_create_marketing_tables.cjs` for the pattern, and the four `20260715090000`-`20260715090003_create_project_billing_*.cjs` migrations for a recent example. Never propose a "companion" or "parity" migration living in a separate EE-only directory — if it isn't in the one chain that `knex migrate:latest` actually runs (`server/migrations` + top-level `ee/server/migrations`), it will never run.

## Declare the shape of each public table

When adding, renaming, dropping or redistributing a public table, update
`scripts/lib/citus-shape-manifest.json` in the same change. Declare its type
as `distributed`, `reference` or `local`. Local includes ordinary PostgreSQL
tables and Citus-managed local tables. Record intentional fresh-install
exceptions separately in `differences`. The three reverse cases specify
their fresh type there, and `vectors` is absent only without pgvector.

The smoke job runs `node scripts/check-citus-shape.mjs` after the combined
CE+EE chain. Use the migration connection variables (`DB_HOST`, `DB_PORT`,
`DB_USER_ADMIN`, `DB_PASSWORD_ADMIN`, `DB_NAME_SERVER`) to run it locally on
a disposable Citus database. Every unexpected, missing or mistyped table
fails the check. Investigate mismatches against the intended schema before
changing the manifest.

## Common Issues

### Issue 1: ALTER TABLE NOT NULL Fails Despite No NULL Values

**Symptom**: Migration fails with "column contains null values" even though SELECT queries show 0 NULL values.

**Cause**:
- SELECT queries may only check coordinator or cached data
- ALTER TABLE validates across ALL shards, which may find NULL values queries missed
- Metadata sync issues between coordinator and workers

**Solution**: Use the Citus-aware approach shown in migration `20251113120000_add_project_number.cjs`:

```javascript
// Check if this is a Citus distributed table
const isCitus = await knex.raw(`
  SELECT EXISTS (
    SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'table_name'::regclass
  ) as is_distributed
`);

if (isCitus.rows[0]?.is_distributed) {
  // Set NOT NULL on all shards first
  await knex.raw(`
    SELECT * FROM run_command_on_shards(
      'table_name',
      $$ALTER TABLE %s ALTER COLUMN column_name SET NOT NULL$$
    )
  `);

  // Update coordinator metadata
  await knex.raw(`
    UPDATE pg_attribute
    SET attnotnull = true
    WHERE attrelid = 'table_name'::regclass
    AND attname = 'column_name'
    AND attnotnull = false
  `);
} else {
  // Standard PostgreSQL
  await knex.raw(`ALTER TABLE table_name ALTER COLUMN column_name SET NOT NULL`);
}
```

### Issue 2: Data Backfill Not Visible Immediately

**Symptom**: UPDATE statements complete successfully, but subsequent SELECT shows unchanged data.

**Cause**: Eventual consistency in distributed systems - changes take time to propagate across shards.

**Solution**:
- Add delays after bulk updates (3-5 seconds)
- Use raw SQL queries to force fresh reads
- Query actual rows, not just COUNT(*), to force distributed query execution

```javascript
// After backfill
await new Promise(resolve => setTimeout(resolve, 5000));

// Force distributed check by querying actual rows
const nullProjects = await knex.raw(`
  SELECT project_id, tenant, project_name
  FROM projects
  WHERE column_name IS NULL
  LIMIT 100
`);
```

### Issue 3: Transaction Isolation Problems

**Symptom**: Changes made in same migration aren't visible to later queries in the migration.

**Cause**: Citus doesn't support all operations inside transactions.

**Solution**: Disable transactions for migrations with distributed operations:

```javascript
// At end of migration file
exports.config = { transaction: false };
```

### Issue 4: ALTER ... SET NOT NULL Fails After Distributing a Non-Empty Table

**Symptom**: `ALTER TABLE x ALTER COLUMN c SET NOT NULL` fails with `column "c" of relation "x" contains null values`, even though every `SELECT ... WHERE c IS NULL` (including per-shard checks and backfills) returns zero rows and the distributed data is fully populated.

**Cause**: `create_distributed_table('x', ...)` was run while `x` already contained rows, and the official follow-up was **not** run. Citus copies the existing rows into the shard tables (`x_<shardid>`) but **leaves the originals in the coordinator's physical heap for the parent relation**. Those shadow rows are unreachable by every Citus-routed statement (all DML is rewritten to the shards), so backfills and `SELECT` checks correctly see them as gone. But `ALTER TABLE ... SET NOT NULL` is core PostgreSQL DDL — `ATRewriteTable` scans the parent relation's physical heap directly and trips over the stranded rows' NULL values.

**Solution**: Run Citus's supported cleanup, `truncate_local_data_after_distributing_table('x')`, after distributing the table. It empties only the coordinator-local parent heap of distributed tables — never shard data. If a **non-distributed** table holds an FK referencing `x`, the function refuses to run (it will not implicitly TRUNCATE-cascade a local table). The correct fix is to make that referrer a proper distributed table co-located with `x` (not to drop/recreate the FK, and never to mutate `pg_dist_*` catalogs). See `server/migrations/20260513100800_distribute_email_reply_tokens.cjs`.

The December 2026 alignment migrations have a narrow exception for the
manifest's local import, template and marketing tables. They detach named
keys during heap cleanup and restore their definitions in the same
transaction. A restored coordinator key cannot enforce a shard-side
delete. The application must enforce the original delete rules in the
transaction that deletes the parent. Take the rule from the PostgreSQL
key: the Citus copy shows `NO ACTION` even where PostgreSQL clears the
reference. Test both deletion and refusal after conversion, as in
`citusShape.integration.test.ts` and `importJobReferences.integration.test.ts`.
Direct SQL deletes bypass the application code.

**The rule**: any migration that runs `create_distributed_table()` on a table that may already contain rows MUST immediately follow with `truncate_local_data_after_distributing_table()` on that table. Skipping it is invisible until the first parent-heap-scanning DDL (like `SET NOT NULL`) runs — possibly many migrations later.

### Issue 5: Upserts Fail With "must be marked IMMUTABLE"

**Symptom**: An `insert(...).onConflict(...).merge(...)` that works locally aborts on a sharded tenant with `functions used in the DO UPDATE SET clause of INSERTs on distributed tables must be marked IMMUTABLE`.

**Cause**: `knex.fn.now()` renders as `CURRENT_TIMESTAMP` and `trx.raw('now()')` as `now()`. Both are only STABLE, and Citus requires every function in the `DO UPDATE SET` target list of an upsert on a distributed table to be IMMUTABLE. The same call is legal in the INSERT values list, in a plain `UPDATE`, and on single-node PostgreSQL — so typecheck, dev and CE stay green and only sharded tenants fail.

**Solution**: Compute the value in Node and bind it as a parameter:

```javascript
await tenantTable(knex, tenant, 'tenant_external_systems')
  .insert({ tenant, key, label })          // fn.now() / column default is fine here
  .onConflict(['tenant', 'key'])
  // Citus rejects STABLE functions (knex.fn.now() → CURRENT_TIMESTAMP) inside
  // ON CONFLICT DO UPDATE SET on distributed tables — must pass a literal.
  .merge({ label, updated_at: new Date().toISOString() });
```

**The rule**: no `fn.now()`, `raw('now()')`, `CURRENT_TIMESTAMP`, `gen_random_uuid()` or any other non-IMMUTABLE function inside a `.merge()` object whose conflict target includes `tenant`. `server/src/test/unit/db/citusUpsertMerge.contract.test.ts` asserts this on the sources.

## Best Practices

### 1. Always Check for Citus (Safely)

Before performing DDL that might behave differently on Citus, check if the table is distributed. **Important**: Wrap the check in try-catch since `pg_dist_partition` doesn't exist in standard PostgreSQL:

```javascript
let isCitusDistributed = false;
try {
  const citusCheck = await knex.raw(`
    SELECT EXISTS (
      SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'table_name'::regclass
    ) as is_distributed
  `);
  isCitusDistributed = citusCheck.rows[0]?.is_distributed;
} catch (error) {
  // pg_dist_partition doesn't exist - standard PostgreSQL
  isCitusDistributed = false;
}

if (isCitusDistributed) {
  // Use Citus-specific approach
} else {
  // Use standard PostgreSQL approach
}
```

For new tenant tables, the shared helper `server/migrations/utils/citusDistribution.cjs` wraps this check: `ensureTenantDistribution(knex, 'my_table')` distributes on `tenant` colocated with `tenants`, and is a no-op on plain PostgreSQL or when the table is already distributed. Migrations that distribute must set `exports.config = { transaction: false }`. A new tenant table also needs registration in the query metadata registry — follow the checklist in [tenant-isolation.md](tenant-isolation.md).

### 2. Use Raw SQL for DDL

Knex's schema builder may not handle Citus correctly. Use raw SQL:

```javascript
// ❌ Avoid
await knex.schema.alterTable('table', (table) => {
  table.string('column').notNullable().alter();
});

// ✅ Prefer
await knex.raw(`ALTER TABLE table ALTER COLUMN column SET NOT NULL`);
```

### 3. Make Migrations Idempotent

Always check if changes already exist:

```javascript
// Check if column exists
const columnExists = await knex.raw(`
  SELECT column_name
  FROM information_schema.columns
  WHERE table_name = 'table_name'
  AND column_name = 'column_name'
`);

if (columnExists.rows.length === 0) {
  // Add column
}
```

### 4. Verify Across All Shards

Don't just count - query actual data:

```javascript
// ❌ May miss issues
const count = await knex('table').whereNull('column').count();

// ✅ Better - forces distributed query
const rows = await knex.raw(`
  SELECT id FROM table WHERE column IS NULL LIMIT 10
`);
```

### 5. Use Citus Helper Functions

Citus provides functions specifically for distributed operations:

- `run_command_on_shards(table, command)` - Run SQL on all shards
- `run_command_on_all_nodes(command)` - Run on coordinator and all workers
- `run_command_on_workers(command)` - Run on all workers

Example:
```javascript
await knex.raw(`
  SELECT * FROM run_command_on_shards(
    'projects',
    $$UPDATE %s SET column = value WHERE condition$$
  )
`);
```

### 6. Add Appropriate Delays

After bulk updates in Citus, add delays:

```javascript
// After backfilling data
console.log('Waiting for distributed changes to propagate...');
await new Promise(resolve => setTimeout(resolve, 5000));
```

### 7. Truncate Local Data After Distributing a Non-Empty Table

Whenever a migration distributes a table that may already hold rows, follow it immediately with the official cleanup:

```javascript
await knex.raw("SELECT create_distributed_table('x', 'tenant', colocate_with => 'y')");
// REQUIRED follow-up — strands no shadow rows in the coordinator parent heap:
await knex.raw('SELECT truncate_local_data_after_distributing_table(?::regclass)', ['x']);
```

Guard it so it stays a no-op on clean installs and re-runs: skip when Citus is absent, when the table is not distributed, or when `pg_relation_size('x'::regclass)` is already 0 (a cleanly-distributed table has a 0-byte parent heap). See Issue 4 for why omitting this surfaces as a confusing `SET NOT NULL` failure later.

## Testing Migrations

### Test on Both PostgreSQL and Citus

1. **Local development**: Usually runs standard PostgreSQL
2. **Staging**: Should mirror production (Citus if prod uses Citus)
3. **Production**: May use Citus

Ensure migrations work in all environments:

```javascript
// Good pattern - works everywhere
const isCitus = await knex.raw(`
  SELECT EXISTS (
    SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'table'::regclass
  ) as is_distributed
`);

if (isCitus.rows[0]?.is_distributed) {
  // Citus-specific logic
} else {
  // Standard PostgreSQL logic
}
```

## Migration Checklist

Before deploying a migration:

- [ ] Migration is idempotent (can be run multiple times safely)
- [ ] Data access goes through `require('./utils/tenantDb.cjs')`, never `import('@alga-psa/db')` — migration runners don't build the workspace package
- [ ] If it distributes a possibly-non-empty table, it calls `truncate_local_data_after_distributing_table()` right after (see Issue 4)
- [ ] Tested on both PostgreSQL and CitusDB
- [ ] Large backfills include delays for propagation
- [ ] DDL changes check for Citus and handle appropriately
- [ ] Uses `exports.config = { transaction: false }` if needed
- [ ] Includes verification steps after data changes
- [ ] Has proper rollback logic in `exports.down`
- [ ] Logs progress for debugging

## References

- [Citus Documentation](https://docs.citusdata.com/)
- [Citus Schema-Based Sharding](https://docs.citusdata.com/en/stable/sharding/data_modeling.html)
- Migration example: `server/migrations/20251113120000_add_project_number.cjs`
