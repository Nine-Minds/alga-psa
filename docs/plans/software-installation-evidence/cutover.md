# Software installation migration

`20270101000000_preserve_software_installations.cjs` gives each existing install a UUID in place. The old primary key makes the reserved `legacy` key unique within each tenant, asset and title. The row has no recorded inventory source, so the first complete snapshot may promote its identity only after matching its known fields to a unique observation. A legacy row with multiple possible matches stays in the history. Its former current status ends when a complete authoritative inventory arrives.

New observations use the identity in the [measurement record](README.md). Writers compare the source values on a key match and abort on a digest mismatch. Size and installation date can change without changing identity. An omitted non-identity field keeps its stored value on a matched row, and a provider sync reporting a blank version preserves the stored version when a single current installation for that source (or an unbound legacy row) matches the remaining identity fields. An explicit manual null clears that field. A full snapshot with a changed identity records removal and addition. A user can correct the identity fields of a particular row by supplying its installation ID. Reinstallation retains first-seen and refreshes the date used by Recent changes.

The asset-row lock covers both the installation pre-image and the timestamp of the last applied complete inventory. Provider observations use the local fetch-start timestamp. The provider APIs exercised here do not supply a common comparable observation sequence. A delayed vendor response carrying stale data from before its request began cannot be identified by this fence alone. A later complete inventory on the same asset takes precedence regardless of source. Per-source history retains distinct identities. Manual PUT replaces the complete asset inventory.

## Before the maintenance window

- Capture a restorable snapshot of the coordinator and shards. Record the row totals by tenant and status, the catalog totals, the old columns, and the view definition and grants.
- Inspect inbound foreign keys and dependent views. Compare both composite cascade keys and the five secondary index definitions on the coordinator and shards. Check that `asset_software`, `software_catalog`, and `assets` are hash distributed by `tenant` and colocated on Citus.
- Read `pg_relation_size('public.asset_software')` on the coordinator. Citus routes normal queries to shards even if stale rows remain in the parent heap. The candidate migration uses DDL defaults to populate both copies. The disposable Citus upgrade reproduced a 16.7 MB stale heap and passed without invoking the Citus truncation helper.
- Budget for locks during expansion as well as during activation. Expansion rewrites the table for the UUID default and builds indexes in one transaction. Both phases set a five-second lock timeout and hold acquired locks until the transaction ends.

## Which installs need the manual step

The migration checks `asset_software` while it still holds the table lock. With no row for any tenant, it runs the switch in the same transaction, so a new install needs no manual step. With any row, current or removed, it leaves the table staged and an operator runs the command below. On Citus, rows left in the coordinator's parent heap after distribution do not count.

An empty install switches while old application instances may still be running. Those instances cannot save software until they are replaced.

While the table is staged, a refused write reports that software changes are paused until an administrator finishes the upgrade. The operator steps for each install type are in the [setup guide](../../getting-started/setup_guide.md#finish-the-software-inventory-upgrade), the [Windows guide](../../getting-started/setup_guide_windows.md#finish-the-software-inventory-upgrade) and the [appliance operator's manual](../../../ee/docs/appliance/operators-manual.md#finish-the-software-inventory-upgrade).

## Writer cutover

1. Apply the existing migration sequence with the normal Knex migration runner and the migration role. This expansion retains the old primary key and defaults so the current release can continue writing. A check constraint, `asset_software_legacy_writers_check`, rejects new installation-aware writes during this stage. The migration requires compatible software catalog distribution if installs are already distributed.
2. Pause manual and API software writes, AMP imports, inventory jobs, retries, and ingest workers. Wait for in-flight writers to finish. Include NinjaOne, Tactical, Datto, Action1 and Xcitium. Verify every process that can write the inventory is ready to run the new code.
3. With writers still paused, run the following command from the repository root against the target coordinator using the migration role. Set `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` and database authentication through the usual PostgreSQL environment.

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
docker run -d --rm --name software-rehearsal-pg -p 127.0.0.1:15436:5432 \
  -e POSTGRES_HOST_AUTH_METHOD=trust pgvector/pgvector:0.8.7-pg15-bookworm
docker run -d --rm --name software-rehearsal-citus -p 127.0.0.1:15437:5432 \
  -e POSTGRES_HOST_AUTH_METHOD=trust citusdata/citus:12.1.6
```

After both clusters accept connections, run the fixtures serially for each engine.

```sh
SOFTWARE_TEST_PORT=15436 node docs/plans/software-installation-evidence/verify-migration.cjs --fresh
SOFTWARE_TEST_PORT=15436 node docs/plans/software-installation-evidence/verify-migration.cjs
SOFTWARE_TEST_PORT=15436 node docs/plans/software-installation-evidence/verify-migration.cjs --early-deployment
SOFTWARE_TEST_PORT=15437 node docs/plans/software-installation-evidence/verify-migration.cjs --citus --fresh
SOFTWARE_TEST_PORT=15437 node docs/plans/software-installation-evidence/verify-migration.cjs --citus
SOFTWARE_TEST_PORT=15437 node docs/plans/software-installation-evidence/verify-migration.cjs --citus --early-deployment
```

Remove the disposable clusters with `docker stop software-rehearsal-pg software-rehearsal-citus`.

The upgrade fixture has 120,000 installs across 12 tenants, 40 assets per tenant and 250 titles per asset. It reuses logical asset and software UUIDs across tenants and includes inactive rows with nullable publisher, version and path. It checks and prints bidirectional `EXCEPT ALL` comparisons and row totals, and checks catalog and tenant/status totals, view grants and dependencies, duplicate keys, foreign keys, cascades, and Citus shard-side definitions. It forces late DDL failure on both databases by replacing the target view name with a table, then checks that the pre-migration state survived. Both database runs hold a reader lock and verify lock-timeout recovery.

### 120,000-row upgrade results

Times are in milliseconds. Each initial activation followed a successful Knex expansion and a deliberately blocked activation attempt. The harness released the reader, verified the expanded constraints and installation identities, then retried.

| Engine | Expansion | Initial lock wait | Initial lock held | Initial activation | Repeat activation | Expansion contention | Activation contention |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| PostgreSQL 15.20 | 1,783 | 0.4 | 349.6 | 353.0 | 8.7 | 5,045 | 5,005.6 |
| PostgreSQL 16.6 / Citus 12.1.6 | 6,202 | 0.4 | 797.6 | 801.5 | 14.5 | 5,042 | 5,012.0 |

The harness also runs the operator command after each path and checks that it changes nothing. A fresh install checks that the migration already switched the table. Both activation contention probes returned SQLSTATE `55P03` from the exclusive lock request, after 5,001.5 ms on PostgreSQL and 5,001.4 ms on Citus. Both subsequent activations committed. Citus used 16 colocated shards on a single coordinator and a 16,662,528-byte stale coordinator heap. Fresh schema and early deployment guard activation also passed on both engines. [Rehearsal output](activation-rehearsal.txt)

### 120,000-row comparison

Both engines measured the same values.

| Measure | Before | After expansion | After activation |
| --- | ---: | ---: | ---: |
| Rows | 120,000 | 120,000 | 120,000 |
| Current installations | 80,160 | | 80,160 |
| Inactive installations | 39,840 | | 39,840 |
| Original rows missing (`EXCEPT ALL`) | | 0 | 0 |
| Rows added or changed (`EXCEPT ALL`) | | 0 | 0 |

The comparison covers the columns that existed before the upgrade. Activation also left every installation ID and key as expansion assigned them: 120,000 rows compared, none missing and none added or changed.

The harness uses a client-side monotonic clock. Expansion covers Knex's migration runner, backfill, DDL and commit. Activation runs the same transaction helper as the `--writers-drained` command. Lock wait spans the explicit coordinator `LOCK TABLE` request and its acknowledgment. Lock held spans that acknowledgment and transaction completion, including the commit acknowledgment. Total activation spans submission of `BEGIN` through transaction completion. These intervals include client scheduling and query round trips. The lock acknowledgment approximates the start of the hold. Any later wait for shard locks during Citus DDL is included in the hold and total. Repeat activation checks the enabled guard under lock and commits without rebuilding the primary key.

Budget the writer pause from the start of draining until the new writers resume. Add the time to drain in-flight work, run post-activation checks and resume writers to the database activation estimate. These runs shared the host with the review stack. Citus expanded the same 120,000 rows in 6,202 ms in the upgrade run and 4,732 ms in the early deployment run. Rehearse on the target topology and representative hardware before scheduling that pause.

For the human review walkthrough, show both tables above alongside the `original columns compared`, `row totals`, `installation identities across activation`, `initial activation`, `repeat activation` and `activation contention` records. Show the expansion and writer-drained activation steps separately. Use the two upgrade commands above to reproduce the rehearsal. [Rehearsal output](activation-rehearsal.txt)

## Export and deletion checks

The server and Temporal JSON exporters select full rows and include the catalog. Workspace AMP carries distinct source installation IDs. Format 2.20 also carries reported architecture and the last installation timestamp. Import assigns new native IDs and regenerates unbound keys from the portable identity fields, with a per-row fallback for older rows or duplicate tuples. The JSON exporters retain reported architecture, inventory source, and reconciliation keys.

The isolated tests exported both current and inactive rows through each JSON entry point, then ran Temporal tenant deletion with an adjacent tenant reusing the same asset, software and installation UUIDs. The neighboring install survived. Separate database tests exercised asset and catalog cascades. The asset delete action already deletes its tenant-scoped install set before deleting the asset.
