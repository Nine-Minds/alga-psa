# Software installation migration

`20261227052416_preserve_software_installations.cjs` gives each existing install a UUID in place. The old primary key makes the reserved `legacy` key unique within each tenant, asset and title. The row has no recorded inventory source, so the first complete snapshot may promote its identity only after matching its known fields to a unique observation. A legacy row with multiple possible matches stays in the history. Its former current status ends when a complete authoritative inventory arrives.

New observations use the identity in the [measurement record](README.md). Writers compare the source values on a key match and abort on a digest mismatch. Size and installation date can change without changing identity. An omitted non-identity field keeps its stored value on a matched row. An explicit manual null clears that field. A full snapshot with a changed identity records removal and addition. A user can correct the identity fields of a particular row by supplying its installation ID. Reinstallation retains first-seen and refreshes the date used by Recent changes.

The asset-row lock covers both the installation pre-image and the timestamp of the last applied complete inventory. Provider observations use the local fetch-start timestamp. The provider APIs exercised here do not supply a common comparable observation sequence. A delayed vendor response carrying stale data from before its request began cannot be identified by this fence alone. A later complete inventory on the same asset takes precedence regardless of source. Per-source history retains distinct identities. Manual PUT replaces the complete asset inventory.

## Before the maintenance window

- Capture a restorable snapshot of the coordinator and shards. Record the row totals by tenant and status, the catalog totals, the old columns, and the view definition and grants.
- Inspect inbound foreign keys and dependent views. Compare both composite cascade keys and the five secondary index definitions on the coordinator and shards. Check that `asset_software`, `software_catalog`, and `assets` are hash distributed by `tenant` and colocated on Citus.
- Read `pg_relation_size('public.asset_software')` on the coordinator. Citus routes normal queries to shards even if stale rows remain in the parent heap. The candidate migration uses DDL defaults to populate both copies. The disposable Citus upgrade reproduced a 16.7 MB stale heap and passed without invoking the Citus truncation helper.
- Size the window using the row count and observed lock duration on representative hardware. The UUID default rewrites the table and index builds occur in the same transaction. The migration bounds lock acquisition to five seconds. It holds acquired locks until commit.

## Writer cutover

1. Apply the existing migration sequence with the normal Knex migration runner and the migration role. This expansion retains the old primary key and defaults so the current release can continue writing. A check constraint rejects new installation-aware writes during this stage. The migration requires compatible software catalog distribution if installs are already distributed.
2. Pause manual and API software writes, AMP imports, inventory jobs, retries, and ingest workers. Wait for in-flight writers to finish. Include NinjaOne, Tactical, Datto, Action1 and Xcitium. Verify every process that can write the inventory is ready to run the new code.
3. With writers still paused, run the following command from the repository root against the target coordinator using the migration role. Set `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` and database authentication through the usual PostgreSQL environment. Fresh databases also require this activation before inventory writes start.

   ```sh
   node server/scripts/cutover-software-installations.cjs --writers-drained
   ```

   The command locks the installation table and switches the primary key, removes the legacy insert default, and enables an update trigger in one transaction. Every installation-aware update flips a stored boolean, including last-seen refreshes and removals. An old insert without a key or an old update without the toggle fails at the database before it can change any rows. Asset and tenant deletion can still cascade. The command can be rerun after a successful activation.

   Early review databases may already have this migration in the Knex ledger and both installation-level keys in place. Run the same command with writers drained. If both the toggle and trigger are absent, it adds them in place, preserving existing installation IDs and siblings. Leave the ledger and keys intact. A partially installed or disabled guard requires inspection before resuming writes.

4. Check tenant/status totals, original rows in both directions, view grants, and physical shard indexes and constraints. Resume the new writers. Monitor failed inventory jobs and check a known side-by-side title on its asset and client views.

A failed expansion rolls back the columns and constraints together. A failed activation leaves the expanded schema in place with the legacy key. Check the Knex migration ledger, constraints and row totals before retrying. Once activation succeeds, recover forward with installation-aware writers or restore the validated pre-cutover snapshot while writers are quiesced. The original key cannot represent multiple installations of one title on an asset.

## Scratch verification

Use fresh, disposable local database clusters listening on non-default loopback ports. The harness creates and drops its own database, uses Knex to run the historical software schema and distribution migrations followed by the candidate, and leaves the shared application database alone.

```sh
SOFTWARE_TEST_PORT=15436 node docs/plans/software-installation-evidence/verify-migration.cjs --fresh
SOFTWARE_TEST_PORT=15436 node docs/plans/software-installation-evidence/verify-migration.cjs
SOFTWARE_TEST_PORT=15436 node docs/plans/software-installation-evidence/verify-migration.cjs --early-deployment
SOFTWARE_TEST_PORT=15437 node docs/plans/software-installation-evidence/verify-migration.cjs --citus --fresh
SOFTWARE_TEST_PORT=15437 node docs/plans/software-installation-evidence/verify-migration.cjs --citus
SOFTWARE_TEST_PORT=15437 node docs/plans/software-installation-evidence/verify-migration.cjs --citus --early-deployment
```

The upgrade fixture has 120,000 installs across 12 tenants, 40 assets per tenant and 250 titles per asset. It reuses logical asset and software UUIDs across tenants and includes inactive rows with nullable publisher, version and path. It checks bidirectional `EXCEPT ALL`, catalog and tenant/status totals, view grants and dependencies, duplicate keys, foreign keys, cascades, and Citus shard-side definitions. It forces late DDL failure on both databases by replacing the target view name with a table, then checks that the pre-migration state survived. Both database runs hold a reader lock and verify lock-timeout recovery.

The plain 120,000-row cutover took 2.1 seconds. The equivalent Citus cutover with the stale heap took 5.9 seconds on the final run. Both lock-contention probes aborted in 5.0 seconds. These are disposable workspace measurements. The separate full CE Knex replay passed 1,525 migrations on PostgreSQL 15.20. Full from-empty replay with Citus 12.1.6 stopped at the existing `20260604120000_create_workflow_data_store_tables.cjs` because its `workflow_runs` colocation target was undistributed. The targeted Citus harness uses PostgreSQL 16.6 with a single coordinator, colocated tenant shards, and the actual software migrations. It verifies the software cutover independently of the earlier workflow schema.

## Export and deletion checks

The server and Temporal JSON exporters select full rows and include the catalog. Workspace AMP carries distinct source installation IDs. Format 2.11 also carries reported architecture and the last installation timestamp. Import assigns new native IDs and regenerates unbound keys from the portable identity fields, with a per-row fallback for older rows or duplicate tuples. The JSON exporters retain reported architecture, inventory source, and reconciliation keys.

The isolated tests exported both current and inactive rows through each JSON entry point, then ran Temporal tenant deletion with an adjacent tenant reusing the same asset, software and installation UUIDs. The neighboring install survived. Separate database tests exercised asset and catalog cascades. The asset delete action already deletes its tenant-scoped install set before deleting the asset.
