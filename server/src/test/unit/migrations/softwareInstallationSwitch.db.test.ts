import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { describe, expect, it } from 'vitest';
import { seedExistingSoftwareInstall } from '../../../../../scripts/lib/upgrade-existing-data.mjs';

const require = createRequire(import.meta.url);
const serverRoot = path.resolve(__dirname, '../../../..');
const original = '20251130120002_create_software_inventory_tables.cjs';
const distribution = '20261112130000_distribute_software_inventory.cjs';
const expansion = '20270101000000_preserve_software_installations.cjs';
const citus = process.env.TEST_DB_BACKEND === 'citus';

const connection = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER_ADMIN || 'postgres',
  password: process.env.DB_PASSWORD_ADMIN || process.env.CITUS_TEST_ADMIN_PASSWORD,
};

const migrate = (db: Knex, names: string[]) => db.migrate.latest({
  migrationSource: {
    getMigrations: async () => names,
    getMigrationName: migration => String(migration),
    getMigration: async migration => require(path.join(serverRoot, 'migrations', String(migration))),
  },
});

/** The documented operator command, with the PG* variables it reads. */
const runSwitchScript = (database: string) => execFileSync(
  process.execPath,
  [path.join(serverRoot, 'scripts/cutover-software-installations.cjs'), '--writers-drained'],
  {
    encoding: 'utf8',
    env: {
      ...process.env,
      PGHOST: connection.host,
      PGPORT: String(connection.port),
      PGUSER: connection.user,
      PGPASSWORD: connection.password ?? '',
      PGDATABASE: database,
    },
  },
);

async function shape(db: Knex) {
  const { rows } = await db.raw(`
    SELECT conname AS name, pg_get_constraintdef(oid) AS definition FROM pg_constraint
    WHERE conrelid = 'asset_software'::regclass ORDER BY conname
  `);
  const { rows: triggers } = await db.raw(`
    SELECT tgname FROM pg_trigger WHERE tgrelid = 'asset_software'::regclass
      AND tgname = 'asset_software_installation_writer_guard'
  `);
  return { constraints: rows as { name: string; definition: string }[], guarded: triggers.length === 1 };
}

function expectSwitched({ constraints, guarded }: Awaited<ReturnType<typeof shape>>) {
  expect(guarded).toBe(true);
  expect(constraints.map(row => row.definition)).toContain('PRIMARY KEY (tenant, asset_id, software_id, install_id)');
  expect(constraints.map(row => row.name)).not.toContain('asset_software_legacy_writers_check');
}

function expectStaged({ constraints, guarded }: Awaited<ReturnType<typeof shape>>) {
  expect(guarded).toBe(false);
  expect(constraints.map(row => row.definition)).toContain('PRIMARY KEY (tenant, asset_id, software_id)');
  expect(constraints.map(row => row.name)).toContain('asset_software_legacy_writers_check');
}

type Existing = 'nothing' | 'stale parent rows' | 'a current row' | 'a removed row';

/** A database at the schema main has, holding `existing` installed software, then migrated. */
async function upgrade(existing: Existing, check: (db: Knex, database: string) => Promise<void>) {
  const database = `software_switch_test_${randomUUID().replaceAll('-', '')}`;
  const admin = knex({ client: 'pg', connection: { ...connection, database: 'postgres' } });
  const db = knex({ client: 'pg', connection: { ...connection, database } });
  let created = false;
  try {
    await admin.raw('CREATE DATABASE ??', [database]);
    created = true;
    await db.raw(`
      CREATE TABLE tenants (tenant uuid PRIMARY KEY, client_name text, email text, product_code text);
      CREATE TABLE clients (tenant uuid, client_id uuid, client_name text, PRIMARY KEY (tenant, client_id));
      CREATE TABLE assets (tenant uuid, asset_id uuid, client_id uuid, asset_tag text, name text, status text, asset_type text,
        PRIMARY KEY (tenant, asset_id));
      CREATE FUNCTION on_update_timestamp() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.updated_at = now(); RETURN NEW; END
      $$;
    `);
    if (citus) {
      await db.raw('CREATE EXTENSION IF NOT EXISTS citus');
      await db.raw("SELECT citus_set_coordinator_host('localhost', 5432)");
      await db.raw("SELECT citus_set_node_property('localhost', 5432, 'shouldhaveshards', true)");
      await db.raw("SELECT create_distributed_table('tenants', 'tenant', shard_count := 4)");
      await db.raw("SELECT create_distributed_table('clients', 'tenant', colocate_with => 'tenants')");
      await db.raw("SELECT create_distributed_table('assets', 'tenant', colocate_with => 'clients')");
    }
    await migrate(db, [original, distribution]);

    if (existing !== 'nothing') {
      const row = { tenant: randomUUID(), asset_id: randomUUID(), software_id: randomUUID() };
      await db('tenants').insert({ tenant: row.tenant });
      await db('assets').insert({ tenant: row.tenant, asset_id: row.asset_id });
      await db('software_catalog').insert({
        tenant: row.tenant, software_id: row.software_id, name: 'Compiler', normalized_name: 'compiler',
      });
      await db('asset_software').insert({ ...row, is_current: existing !== 'a removed row' });
    }
    if (existing === 'stale parent rows') {
      // An older distribution left its rows in the coordinator's parent table. No query reads them.
      const foreignKeys = (await shape(db)).constraints.filter(key => key.definition.startsWith('FOREIGN KEY'));
      for (const key of foreignKeys) await db.raw('ALTER TABLE asset_software DROP CONSTRAINT ??', [key.name]);
      await db.raw("SELECT undistribute_table('asset_software')");
      await db.raw("SELECT create_distributed_table('asset_software', 'tenant', colocate_with => 'assets')");
      for (const key of foreignKeys) await db.raw(`ALTER TABLE asset_software ADD CONSTRAINT ?? ${key.definition}`, [key.name]);
      await db('asset_software').delete();
      const { rows: [heap] } = await db.raw("SELECT pg_relation_size('asset_software') AS bytes");
      expect(Number(heap.bytes)).toBeGreaterThan(0);
      expect(await db('asset_software').first()).toBeUndefined();
    }

    await migrate(db, [original, distribution, expansion]);
    await check(db, database);
  } finally {
    await db.destroy();
    if (created) await admin.raw('DROP DATABASE ?? WITH (FORCE)', [database]);
    await admin.destroy();
  }
}

describe('the software installation switch during migration', () => {
  const empty: Existing[] = citus ? ['nothing', 'stale parent rows'] : ['nothing'];

  it.each(empty)('runs with %s installed, and the operator command then changes nothing', async existing => {
    await upgrade(existing, async (db, database) => {
      const migrated = await shape(db);
      expectSwitched(migrated);
      expect(runSwitchScript(database)).toContain('Software installation cutover complete');
      expect(await shape(db)).toEqual(migrated);
    });
  });

  it.each(['a current row', 'a removed row'] as const)('waits for the operator when there is %s', async existing => {
    await upgrade(existing, async (db, database) => {
      expectStaged(await shape(db));
      const before = await db('asset_software').select();
      runSwitchScript(database);
      const switched = await shape(db);
      expectSwitched(switched);
      runSwitchScript(database);
      expect(await shape(db)).toEqual(switched);
      expect(await db('asset_software').select()).toEqual(before);
    });
  });

  it('seeds the upgrade-order fixture safely on pre-cutover, staged, and post-cutover schemas', async () => {
    // 1. Pre-cutover legacy schema (no install_key column): seeding succeeds and
    // keeps the subsequent expansion migration on the staged path.
    const legacyDbName = `software_seed_legacy_${randomUUID().replaceAll('-', '')}`;
    const admin = knex({ client: 'pg', connection: { ...connection, database: 'postgres' } });
    const legacyDb = knex({ client: 'pg', connection: { ...connection, database: legacyDbName } });
    let legacyCreated = false;
    try {
      await admin.raw('CREATE DATABASE ??', [legacyDbName]);
      legacyCreated = true;
      await legacyDb.raw(`
        CREATE TABLE tenants (tenant uuid PRIMARY KEY, client_name text, email text, product_code text);
        CREATE TABLE clients (tenant uuid, client_id uuid, client_name text, PRIMARY KEY (tenant, client_id));
        CREATE TABLE assets (tenant uuid, asset_id uuid, client_id uuid, asset_tag text, name text, status text, asset_type text,
          PRIMARY KEY (tenant, asset_id));
        CREATE FUNCTION on_update_timestamp() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN NEW.updated_at = now(); RETURN NEW; END
        $$;
      `);
      if (citus) {
        await legacyDb.raw('CREATE EXTENSION IF NOT EXISTS citus');
        await legacyDb.raw("SELECT citus_set_coordinator_host('localhost', 5432)");
        await legacyDb.raw("SELECT citus_set_node_property('localhost', 5432, 'shouldhaveshards', true)");
        await legacyDb.raw("SELECT create_distributed_table('tenants', 'tenant', shard_count := 4)");
        await legacyDb.raw("SELECT create_distributed_table('clients', 'tenant', colocate_with => 'tenants')");
        await legacyDb.raw("SELECT create_distributed_table('assets', 'tenant', colocate_with => 'clients')");
      }
      await migrate(legacyDb, [original, distribution]);
      expect(await legacyDb.schema.hasColumn('asset_software', 'install_key')).toBe(false);

      await seedExistingSoftwareInstall(legacyDb);
      expect(await legacyDb('asset_software').select('version')).toEqual([{ version: '1.0' }]);

      await migrate(legacyDb, [original, distribution, expansion]);
      expectStaged(await shape(legacyDb));
    } finally {
      await legacyDb.destroy();
      if (legacyCreated) await admin.raw('DROP DATABASE ?? WITH (FORCE)', [legacyDbName]);
      await admin.destroy();
    }

    // 2. Staged schema (asset_software_legacy_writers_check active): seeding succeeds.
    await upgrade('a current row', async db => {
      expectStaged(await shape(db));
      await seedExistingSoftwareInstall(db);
      expect(await db('asset_software').where({ version: '1.0', install_key: 'legacy' })).toHaveLength(1);
    });

    // 3. Post-cutover already-switched schema (NOT NULL install_key, no default, 4-column PK):
    // seeding succeeds without SQLSTATE 23502.
    await upgrade('nothing', async db => {
      expectSwitched(await shape(db));
      await seedExistingSoftwareInstall(db);
      expect(await db('asset_software').select('version', 'install_key')).toEqual([
        { version: '1.0', install_key: 'legacy' },
      ]);
    });
  });
});
