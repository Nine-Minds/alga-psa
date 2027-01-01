'use strict';

// Run only on a disposable PostgreSQL cluster. Usage is documented in cutover.md.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const knex = require('knex');
const { cutoverSoftwareInstallations } = require('../../../server/migrations/utils/softwareInstallationCutover.cjs');

const original = '20251130120002_create_software_inventory_tables.cjs';
const distribute = '20261112130000_distribute_software_inventory.cjs';
const candidate = '20270101000000_preserve_software_installations.cjs';
const citus = process.argv.includes('--citus');
const fresh = process.argv.includes('--fresh');
const earlyDeployment = process.argv.includes('--early-deployment');
assert.ok(!earlyDeployment || !fresh, 'The early deployment fixture needs existing rows');
const port = Number(process.env.SOFTWARE_TEST_PORT);
const name = `software_migration_test_${process.pid}`;
assert.ok(port >= 1024 && port !== 5432, 'Use a dedicated disposable cluster on a non-default port');
const connection = { host: '127.0.0.1', port, user: 'postgres' };
const admin = knex({ client: 'pg', connection: { ...connection, database: 'postgres' } });
const db = knex({ client: 'pg', connection: { ...connection, database: name } });
const originalColumns = 'tenant, asset_id, software_id, version, install_date, install_path, size_bytes, first_seen_at, last_seen_at, is_current, uninstalled_at';
const migrate = names => db.migrate.latest({
  migrationSource: {
    getMigrations: () => names,
    getMigrationName: migration => migration,
    getMigration: migration => require(`../../../server/migrations/${migration}`),
  },
});
const installed = async () => (await db.raw('SELECT count(*)::int AS count FROM asset_software')).rows[0].count;
const constraints = async () => (await db.raw(`
  SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
  WHERE conrelid = 'asset_software'::regclass ORDER BY conname
`)).rows;
const indexes = async () => (await db.raw(`
  SELECT indexname, indexdef FROM pg_indexes
  WHERE tablename = 'asset_software' AND indexname LIKE 'idx_asset_software%' ORDER BY indexname
`)).rows;
const shardIndexes = async () => (await db.raw(`
  SELECT s.shardid, i.indexrelid::regclass::text AS indexname, pg_get_indexdef(i.indexrelid) AS indexdef
  FROM pg_index i JOIN pg_dist_shard s ON i.indrelid = to_regclass('asset_software_' || s.shardid)
  WHERE s.logicalrelid = 'asset_software'::regclass AND NOT i.indisunique
  ORDER BY s.shardid, indexname
`)).rows;
const columns = async () => (await db.raw(`
  SELECT attname FROM pg_attribute
  WHERE attrelid = 'v_asset_software_details'::regclass AND attnum > 0 AND NOT attisdropped
  ORDER BY attnum
`)).rows.map(row => row.attname);
const summary = async () => (await db.raw(`
  SELECT tenant, is_current, count(*)::int FROM asset_software GROUP BY 1, 2 ORDER BY 1, 2
`)).rows;
const report = (phase, values) => console.log(JSON.stringify({ phase, ...values }));
const totals = rows => rows.reduce((total, row) => {
  total[row.is_current ? 'current' : 'inactive'] += row.count;
  return total;
}, { current: 0, inactive: 0 });
// EXCEPT ALL in both directions keeps multiplicity: a changed row counts once on each side.
const difference = async (saved, live) => {
  const count = async (left, right) => (await db.raw(
    `SELECT count(*)::int AS count FROM (${left} EXCEPT ALL ${right}) delta`)).rows[0].count;
  return { missing: await count(saved, live), addedOrChanged: await count(live, saved) };
};

// Observe the same SQL and transaction boundaries used by the production
// command. Knex resolves the transaction promise after COMMIT or ROLLBACK.
async function measureActivation(label, expectedError) {
  const lockSql = 'LOCK TABLE public.asset_software IN ACCESS EXCLUSIVE MODE';
  let began;
  let lockRequested;
  let lockAcknowledged;
  let lockFailed;
  const onQuery = ({ sql }) => {
    if (sql === 'BEGIN;') began = performance.now();
    if (sql === lockSql) lockRequested = performance.now();
  };
  const onResponse = (_response, { sql }) => {
    if (sql === lockSql) lockAcknowledged = performance.now();
  };
  const onError = (_error, { sql }) => {
    if (sql === lockSql) lockFailed = performance.now();
  };
  db.on('query', onQuery);
  db.on('query-response', onResponse);
  db.on('query-error', onError);
  try {
    const activation = cutoverSoftwareInstallations(db);
    if (expectedError) await assert.rejects(activation, { code: expectedError });
    else await activation;
    const finished = performance.now();
    assert.ok(began <= lockRequested);
    assert.ok(expectedError ? lockFailed >= lockRequested && lockAcknowledged === undefined
      : lockAcknowledged >= lockRequested && lockFailed === undefined);
    console.log(JSON.stringify({
      phase: label,
      result: expectedError ?? 'committed',
      lockWaitMs: Number(((lockFailed ?? lockAcknowledged) - lockRequested).toFixed(1)),
      lockHeldMs: expectedError ? null : Number((finished - lockAcknowledged).toFixed(1)),
      transactionMs: Number((finished - began).toFixed(1)),
    }));
  } finally {
    db.removeListener('query', onQuery);
    db.removeListener('query-response', onResponse);
    db.removeListener('query-error', onError);
  }
}

// The operator command itself, not the function behind it.
function runOperatorScript() {
  const script = path.join(__dirname, '../../../server/scripts/cutover-software-installations.cjs');
  const result = spawnSync(process.execPath, [script, '--writers-drained'], {
    encoding: 'utf8',
    env: { ...process.env, PGHOST: connection.host, PGPORT: String(port), PGUSER: connection.user, PGDATABASE: name },
  });
  assert.equal(result.status, 0, result.stderr);
}
const primaryKey = async () => (await constraints()).find(row => row.definition.startsWith('PRIMARY KEY')).definition;
const guardPending = async () => (await constraints()).some(row => row.conname === 'asset_software_legacy_writers_check');

async function run() {
  await admin.raw('CREATE DATABASE ??', [name]);
  try {
    const { rows: [{ server_version }] } = await db.raw('SHOW server_version');
    if (citus) {
      await db.raw('CREATE EXTENSION IF NOT EXISTS citus');
      const { rows: [{ extversion }] } = await db.raw("SELECT extversion FROM pg_extension WHERE extname = 'citus'");
      console.log(`PostgreSQL ${server_version}, Citus ${extversion}`);
      await db.raw("SELECT citus_set_coordinator_host('localhost', 5432)");
      await db.raw("SELECT citus_set_node_property('localhost', 5432, 'shouldhaveshards', true)");
    }
    if (!citus) console.log(`PostgreSQL ${server_version}`);
    await db.raw(`
      CREATE TABLE tenants (tenant uuid PRIMARY KEY);
      CREATE TABLE clients (tenant uuid, client_id uuid, client_name text, PRIMARY KEY (tenant, client_id));
      CREATE TABLE assets (tenant uuid, asset_id uuid, client_id uuid, name text, asset_type text,
        PRIMARY KEY (tenant, asset_id));
      CREATE FUNCTION on_update_timestamp() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.updated_at = now(); RETURN NEW; END
      $$;
    `);

    if (citus) {
      await db.raw("SELECT create_distributed_table('tenants', 'tenant', shard_count := 16)");
      await db.raw("SELECT create_distributed_table('clients', 'tenant', colocate_with => 'tenants')");
      await db.raw("SELECT create_distributed_table('assets', 'tenant', colocate_with => 'clients')");
    }
    await migrate([original]);
    await db.raw('CREATE ROLE software_fixture_reader').catch(error => {
      if (error.code !== '42710') throw error;
    });
    if (!fresh) {
      await db.raw(`
        INSERT INTO tenants SELECT md5(n::text)::uuid FROM generate_series(1, 12) n;
        INSERT INTO clients SELECT tenant, md5('client')::uuid, 'Example client' FROM tenants;
        INSERT INTO assets
          SELECT tenant, md5('device' || d)::uuid, md5('client')::uuid, 'Workstation ' || d, 'workstation'
          FROM tenants CROSS JOIN generate_series(1, 40) d;
        INSERT INTO software_catalog (tenant, software_id, name, normalized_name, publisher)
          SELECT tenant, md5('software' || s)::uuid, 'Example ' || s, 'example ' || s,
            CASE WHEN s % 3 = 0 THEN NULL ELSE 'Example Org' END
          FROM tenants CROSS JOIN generate_series(1, 250) s;
        INSERT INTO asset_software
          SELECT md5(n::text)::uuid, md5('device' || d)::uuid, md5('software' || s)::uuid,
            CASE WHEN s % 3 = 0 THEN NULL ELSE '1.3' END,
            DATE '2026-09-03', CASE WHEN s % 3 = 0 THEN NULL ELSE '/opt/example' END, 123456,
            '2026-09-03 04:00:00+00', '2026-10-06 22:00:00+00', s % 3 <> 0,
            CASE WHEN s % 3 = 0 THEN '2026-10-08 22:00:00+00'::timestamptz END
          FROM generate_series(1, 12) n CROSS JOIN generate_series(1, 40) d CROSS JOIN generate_series(1, 250) s;
      `);
    }

    await migrate([original, distribute]);

    if (citus && !fresh) {
      // Recreate the stale parent heap left by older distributions that did
      // not clean up after copying rows to shards.
      const foreignKeys = (await constraints()).filter(row => row.definition.startsWith('FOREIGN KEY'));
      for (const key of foreignKeys) await db.raw('ALTER TABLE asset_software DROP CONSTRAINT ??', [key.conname]);
      await db.raw("SELECT undistribute_table('asset_software')");
      await db.raw("SELECT create_distributed_table('asset_software', 'tenant', colocate_with => 'assets')");
      for (const key of foreignKeys) await db.raw(`ALTER TABLE asset_software ADD CONSTRAINT ?? ${key.definition}`, [key.conname]);
      const { rows: [{ bytes }] } = await db.raw("SELECT pg_relation_size('asset_software') AS bytes");
      assert.ok(Number(bytes) > 0);
      console.log(`Stale coordinator heap: ${bytes} bytes`);
    }

    await db.raw('GRANT SELECT ON v_asset_software_details TO software_fixture_reader');
    await db.raw('CREATE VIEW software_fixture_dependent AS SELECT tenant, version FROM v_asset_software_details');
    await db.raw(`CREATE TABLE software_fixture_before AS SELECT ${originalColumns} FROM asset_software`);
    const originalRows = `SELECT ${originalColumns} FROM asset_software`;
    const assertOriginalRows = async phase => {
      const delta = await difference('SELECT * FROM software_fixture_before', originalRows);
      if (phase) {
        report(`original columns compared ${phase}`, {
          rowsBeforeExpansion: beforeCount, rowsCompared: await installed(),
          rowsMissing: delta.missing, rowsAddedOrChanged: delta.addedOrChanged,
        });
      }
      assert.deepEqual(delta, { missing: 0, addedOrChanged: 0 });
    };
    const beforeCount = await installed();
    const beforeCatalog = await db('software_catalog').count('* as total').first();
    const beforeSummary = await summary();
    const beforeConstraints = await constraints();
    const beforeIndexes = await indexes();
    const beforeShardIndexes = citus ? await shardIndexes() : [];
    const beforeColumns = await columns();

    if (!fresh) {
      // Force failure at the last DDL, after changing constraints and backfilling.
      await db.raw('ALTER VIEW v_asset_software_details RENAME TO software_fixture_original_view');
      // A conflicting table makes CREATE OR REPLACE VIEW fail.
      await db.raw('CREATE TABLE v_asset_software_details (tenant uuid)');
      await assert.rejects(migrate([original, distribute, candidate]), /is not a view/);
      assert.deepEqual(await constraints(), beforeConstraints);
      assert.equal(await installed(), beforeCount);
      await assertOriginalRows();
      assert.equal(await db.schema.hasColumn('asset_software', 'install_id'), false);
      assert.equal(await db.schema.hasColumn('assets', 'software_inventory_observed_at'), false);
      await db.raw('DROP TABLE v_asset_software_details');
      await db.raw('ALTER VIEW software_fixture_original_view RENAME TO v_asset_software_details');

      const blocker = await db.transaction();
      try {
        await blocker.raw('SELECT 1 FROM asset_software LIMIT 1');
        const blockedAt = performance.now();
        await assert.rejects(migrate([original, distribute, candidate]), /lock timeout/);
        console.log(`Expansion lock contention failed safely after ${Math.round(performance.now() - blockedAt)} ms`);
      } finally {
        await blocker.rollback();
      }
    }

    const start = performance.now();
    await migrate([original, distribute, candidate]);
    console.log(`Expansion (${fresh ? 'fresh' : 'upgrade'}): ${beforeCount} rows, ${Math.round(performance.now() - start)} ms including migration runner, backfill, DDL and commit`);
    // With no installations there is no old writer to wait for, so the migration
    // switches by itself. Any existing row leaves the switch to the operator.
    assert.equal(await primaryKey(), fresh
      ? 'PRIMARY KEY (tenant, asset_id, software_id, install_id)'
      : 'PRIMARY KEY (tenant, asset_id, software_id)');
    assert.equal(await guardPending(), !fresh);
    const expandedCount = await installed();
    if (!fresh) {
      await assertOriginalRows('after expansion');
      const { tenant, asset_id, software_id } = await db('asset_software').first();
      const values = { tenant, asset_id, software_id };
      const fixture = await db('asset_software').where(values).first();
      // The N-1 writer supplies neither install_id nor install_key and updates by title.
      await db('asset_software').where(values).delete();
      await db('asset_software').insert(Object.fromEntries(originalColumns.split(', ').map(column => [column, fixture[column]])));
      await db('asset_software').insert({ ...values, version: 'from old writer' })
        .onConflict(['tenant', 'asset_id', 'software_id']).merge(['version']);
      assert.equal((await db('asset_software').where(values).first()).version, 'from old writer');
      await db('asset_software').where(values).update({ version: fixture.version });
      assert.equal((await db('asset_software').where(values).first()).install_key, 'legacy');
      await assert.rejects(db('asset_software').insert({ ...values, install_key: 'side-by-side' }), { code: '23514' });
    }
    if (earlyDeployment) {
      // Recreate the first published migration, including its Knex ledger entry.
      // It switched keys immediately and had neither the toggle nor the trigger.
      await db.raw('ALTER TABLE asset_software DROP CONSTRAINT asset_software_legacy_writers_check');
      await db.raw('ALTER TABLE asset_software DROP CONSTRAINT asset_software_pkey');
      await db.raw('ALTER TABLE asset_software ADD PRIMARY KEY (tenant, asset_id, software_id, install_id)');
      await db.raw('ALTER TABLE asset_software ALTER COLUMN install_key DROP DEFAULT');
      await db.raw('ALTER TABLE asset_software DROP COLUMN installation_write_toggle');
      const { tenant, asset_id, software_id } = await db('asset_software').first();
      const slot = db('asset_software').where({ tenant, asset_id, software_id });
      const sibling = { tenant, asset_id, software_id, install_key: 'early-sibling' };
      await db('asset_software').insert({
        ...sibling, architecture: 'arm64', last_installed_at: '2026-12-01T12:00:00Z', inventory_source: 'ninjaone',
      });
      const before = await slot.clone().orderBy('install_id');
      assert.equal(before.length, 2);
      assert.deepEqual((await migrate([original, distribute, candidate]))[1], []);
      await measureActivation('early deployment guard activation');
      assert.deepEqual(await slot.clone().orderBy('install_id'),
        before.map(row => ({ ...row, installation_write_toggle: false })));
      await assert.rejects(slot.clone().update({ version: 'legacy overwrite' }), { code: '55000' });
      await db('asset_software').where(sibling).delete();
    }
    await db.raw(`CREATE TABLE software_fixture_expanded AS
      SELECT tenant, asset_id, software_id, install_id, install_key FROM asset_software`);
    const identityDifference = () => difference('SELECT * FROM software_fixture_expanded',
      'SELECT tenant, asset_id, software_id, install_id, install_key FROM asset_software');
    const assertExpandedIdentities = async () => {
      assert.deepEqual(await identityDifference(), { missing: 0, addedOrChanged: 0 });
    };

    if (!fresh && !earlyDeployment) {
      const expandedConstraints = await constraints();
      const blocker = await db.transaction();
      try {
        await blocker.raw('LOCK TABLE public.asset_software IN ACCESS SHARE MODE');
        await measureActivation('activation contention', '55P03');
      } finally {
        await blocker.rollback();
      }
      assert.deepEqual(await constraints(), expandedConstraints);
      await assertExpandedIdentities();
    }

    if (!earlyDeployment && !fresh) await measureActivation('initial activation');
    await measureActivation('repeat activation');
    const beforeScript = await constraints();
    runOperatorScript();
    assert.deepEqual(await constraints(), beforeScript);
    assert.equal(await guardPending(), false);
    report('operator script after the switch', { result: 'no change' });
    const identityDelta = await identityDifference();
    // The early deployment snapshot follows its guard activation, so it cannot
    // speak for activation as a whole. That path compares full rows above.
    if (!earlyDeployment) {
      report('installation identities across activation', {
        rowsCompared: await installed(), identitiesMissing: identityDelta.missing,
        identitiesAddedOrChanged: identityDelta.addedOrChanged,
        installationIdsUnchanged: identityDelta.missing === 0 && identityDelta.addedOrChanged === 0,
      });
    }
    await assertExpandedIdentities();
    const afterConstraints = await constraints();
    assert.deepEqual(afterConstraints.filter(row => row.definition.startsWith('FOREIGN KEY')),
      beforeConstraints.filter(row => row.definition.startsWith('FOREIGN KEY')));
    assert.ok(afterConstraints.some(row => row.definition === 'PRIMARY KEY (tenant, asset_id, software_id, install_id)'));
    assert.ok(afterConstraints.some(row => row.definition === 'UNIQUE (tenant, asset_id, software_id, install_key)'));
    assert.deepEqual(await indexes(), beforeIndexes);
    assert.deepEqual(await columns(), [...beforeColumns, 'install_id', 'architecture', 'last_installed_at']);
    const afterSummary = await summary();
    const afterCount = await installed();
    report('row totals', {
      rows: { beforeExpansion: beforeCount, afterExpansion: expandedCount, afterActivation: afterCount },
      before: totals(beforeSummary), after: totals(afterSummary),
      tenantStatusGroups: { before: beforeSummary.length, after: afterSummary.length },
    });
    assert.equal(expandedCount, beforeCount);
    assert.deepEqual(afterSummary, beforeSummary);
    assert.deepEqual(await db('software_catalog').count('* as total').first(), beforeCatalog);
    assert.equal(await installed(), beforeCount);
    assert.equal((await db('asset_software').where({ install_key: 'legacy' }).whereNotNull('install_id')
      .count('* as total').first()).total, String(beforeCount));
    await assertOriginalRows('after activation');
    assert.equal((await db.raw("SELECT has_table_privilege('software_fixture_reader', 'v_asset_software_details', 'SELECT') AS allowed")).rows[0].allowed, true);
    await db.raw('SELECT * FROM software_fixture_dependent LIMIT 1');

    if (citus) {
      const { rows } = await db.raw(`
        SELECT regexp_replace(con.conname, '_[0-9]+$', '') AS name, count(*)::int AS shards
        FROM pg_constraint con
        JOIN pg_dist_shard s ON con.conrelid = to_regclass('asset_software_' || s.shardid)
        WHERE s.logicalrelid = 'asset_software'::regclass
        GROUP BY 1
      `);
      for (const constraint of afterConstraints) {
        if (!constraint.definition.startsWith('NOT NULL')) assert.equal(rows.find(row => row.name === constraint.conname)?.shards, 16);
      }
      assert.equal(beforeShardIndexes.length, 16 * 5);
      assert.deepEqual(await shardIndexes(), beforeShardIndexes);
    }

    if (!fresh) {
      const { tenant, asset_id, software_id } = await db('asset_software').first();
      const values = { tenant, asset_id, software_id };
      await assert.rejects(db('asset_software').insert({ ...values, install_key: 'legacy' }), { code: '23505' });
      await db('asset_software').insert({ ...values, install_key: 'test-only-sibling' });
      const slot = db('asset_software').where(values);
      const beforeOldWrite = await slot.clone().orderBy('install_key');
      await assert.rejects(db('asset_software').insert(values), { code: '23502' });
      await assert.rejects(slot.clone().update({ version: 'from old writer' }), { code: '55000' });
      await assert.rejects(slot.clone().update({ last_seen_at: db.fn.now() }), { code: '55000' });
      await assert.rejects(slot.clone().update({ is_current: false }), { code: '55000' });
      assert.deepEqual(await slot.clone().orderBy('install_key'), beforeOldWrite);
      await slot.clone().where({ install_key: 'test-only-sibling' }).update({
        version: 'from new writer',
        installation_write_toggle: db.raw('NOT installation_write_toggle'),
      });
      assert.equal((await slot.clone().where({ install_key: 'test-only-sibling' }).first()).version, 'from new writer');
      assert.deepEqual(await slot.clone().where({ install_key: 'legacy' }).first(), beforeOldWrite[0]);
      const { tenant: otherTenant } = await db('tenants').whereNot({ tenant }).first();
      const foreignAssetId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
      const foreignSoftwareId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
      await db('assets').insert({ tenant: otherTenant, asset_id: foreignAssetId });
      await db('software_catalog').insert({
        tenant: otherTenant, software_id: foreignSoftwareId, name: 'Foreign title', normalized_name: 'foreign title',
      });
      await assert.rejects(db('asset_software').insert({ ...values, asset_id: foreignAssetId, install_key: 'test' }), { code: '23503' });
      await assert.rejects(db('asset_software').insert({ ...values, software_id: foreignSoftwareId, install_key: 'test' }), { code: '23503' });
      await db('assets').where({ tenant, asset_id }).delete();
      assert.equal(await db('asset_software').where({ tenant, asset_id }).first(), undefined);
      assert.equal((await db('asset_software').where({ asset_id }).whereNot({ tenant }).count('* as total').first()).total, '2750');
      await db('software_catalog').where({ tenant, software_id }).delete();
      assert.equal(await db('asset_software').where({ tenant, software_id }).first(), undefined);
      assert.equal((await db('asset_software').where({ software_id }).whereNot({ tenant }).count('* as total').first()).total, '440');
    }
    if (fresh) {
      // The switched schema refuses an old writer without any operator step.
      const ids = { tenant: '11111111-1111-1111-1111-111111111111', asset_id: '22222222-2222-2222-2222-222222222222' };
      const values = { ...ids, software_id: '33333333-3333-3333-3333-333333333333' };
      await db('tenants').insert({ tenant: ids.tenant });
      await db('assets').insert(ids);
      await db('software_catalog').insert({
        tenant: ids.tenant, software_id: values.software_id, name: 'Fresh title', normalized_name: 'fresh title',
      });
      await assert.rejects(db('asset_software').insert(values), { code: '23502' });
      await db('asset_software').insert({ ...values, install_key: 'first' });
      await db('asset_software').insert({ ...values, install_key: 'second' });
      await assert.rejects(db('asset_software').where(values).update({ version: 'from old writer' }), { code: '55000' });
    }
    console.log('PASS: software migration and activation checks');
  } finally {
    await db.destroy();
    await admin.raw('DROP DATABASE ??', [name]);
  }
}
run().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => admin.destroy());
