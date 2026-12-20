import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  addPreExistingNormalizedSchema, verifyInvitationMigrationLifecycle, verifyInvitationWriters,
} from './userInvitationEmailCompatibility.fixture';

const require = createRequire(import.meta.url);
const migration = require(path.resolve(__dirname, '..', '20261103130000_add_normalized_email_to_user_invitations.cjs'));
const original = require(path.resolve(__dirname, '..', '20260722130000_create_user_invitations_table.cjs'));
const compatibility = require(path.resolve(__dirname, '..', '20261103130100_preserve_legacy_user_invitation_writes.cjs'));
const citusConnectionString = process.env.TEST_CITUS_DATABASE_URL;
const databaseName = process.env.TEST_CITUS_DATABASE_NAME ?? `user_invite_citus_${randomUUID().replaceAll('-', '')}`;
if (!/^user_invite_citus_[a-f0-9]{16,32}$/.test(databaseName)) {
  throw new Error('TEST_CITUS_DATABASE_NAME must be a unique user_invite_citus_<hex> name.');
}
let admin: Knex | undefined;
let db: Knex | undefined;
let workerAdmin: Knex | undefined;
let coordinatorDatabaseCreated = false;
let workerDatabaseCreated = false;

describe.skipIf(!citusConnectionString)('user invitation normalized email migration on Citus', () => {
  beforeAll(async () => {
    const adminUrl = new URL(citusConnectionString!);
    adminUrl.pathname = '/postgres';
    admin = knex({ client: 'pg', connection: adminUrl.toString(), pool: { min: 0, max: 1 } });
    await admin.raw('CREATE DATABASE ??', [databaseName]);
    coordinatorDatabaseCreated = true;

    const testUrl = new URL(citusConnectionString!);
    testUrl.pathname = `/${databaseName}`;
    db = knex({ client: 'pg', connection: testUrl.toString(), pool: { min: 0, max: 2 } });
    await db.raw('CREATE EXTENSION citus');
    const nodes = await db.raw('SELECT count(*)::int AS count FROM pg_dist_node WHERE isactive AND groupid <> 0');
    if (nodes.rows[0].count === 0) {
      const workerHost = process.env.TEST_CITUS_WORKER_HOST;
      const workerPort = Number(process.env.TEST_CITUS_WORKER_PORT || 5432);
      const workerDatabaseUrl = process.env.TEST_CITUS_WORKER_DATABASE_URL;
      if (!workerHost || !workerDatabaseUrl) {
        throw new Error('Set TEST_CITUS_WORKER_HOST and TEST_CITUS_WORKER_DATABASE_URL for an isolated Citus worker.');
      }
      const workerAdminUrl = new URL(workerDatabaseUrl);
      workerAdminUrl.pathname = '/postgres';
      workerAdmin = knex({ client: 'pg', connection: workerAdminUrl.toString(), pool: { min: 0, max: 1 } });
      await workerAdmin.raw('CREATE DATABASE ??', [databaseName]);
      workerDatabaseCreated = true;
      const workerDbUrl = new URL(workerDatabaseUrl);
      workerDbUrl.pathname = `/${databaseName}`;
      const workerDb = knex({ client: 'pg', connection: workerDbUrl.toString(), pool: { min: 0, max: 1 } });
      try { await workerDb.raw('CREATE EXTENSION citus'); }
      finally { await workerDb.destroy(); }
      await db.raw('SELECT citus_add_node(?, ?)', [workerHost, workerPort]);
    }
    await db.schema.createTable('tenants', (table) => table.uuid('tenant').primary());
    await db.raw("SELECT create_distributed_table('tenants', 'tenant', shard_count => 4)");
  }, 120_000);

  beforeEach(async () => {
    await original.down(db!);
    await original.up(db!);
  }, 120_000);

  afterAll(async () => {
    await db?.destroy();
    if (admin && coordinatorDatabaseCreated) {
      await admin.raw(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ?`, [databaseName]);
      await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]);
    }
    await admin?.destroy();
    if (workerAdmin && workerDatabaseCreated) {
      await workerAdmin.raw(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ?`, [databaseName]);
      await workerAdmin.raw('DROP DATABASE IF EXISTS ??', [databaseName]);
    }
    await workerAdmin?.destroy();
  });

  async function createTenants() {
    const tenant = randomUUID();
    const otherTenant = randomUUID();
    await db!('tenants').insert([{ tenant }, { tenant: otherTenant }]);
    return { tenant, otherTenant };
  }

  async function verifyShards() {
    const distribution = await db!.raw(`
      SELECT distribution_column FROM citus_tables WHERE table_name = 'user_invitations'::regclass
    `);
    expect(distribution.rows).toEqual([{ distribution_column: 'tenant' }]);
    const placements = await db!.raw(`
      SELECT * FROM run_command_on_placements('user_invitations', $cmd$
        SELECT attnotnull AND EXISTS (
          SELECT 1 FROM pg_index
          WHERE indrelid = attrelid AND pg_get_indexdef(indexrelid) LIKE '%%(tenant, email_normalized)'
        )
        FROM pg_attribute WHERE attrelid = '%s'::regclass AND attname = 'email_normalized'
      $cmd$)
    `);
    expect(placements.rows).toHaveLength(4);
    for (const placement of placements.rows) {
      expect(placement).toMatchObject({ nodename: process.env.TEST_CITUS_WORKER_HOST, success: true, result: 't' });
    }
  }

  it.each([false, true])('keeps both historical writers working through migration and rollback (pre-existing key: %s)', async (preExisting) => {
    const tenants = await createTenants();
    await verifyInvitationMigrationLifecycle({ db: db!, migration, compatibility, ...tenants, preExisting, verifyShards });
  }, 120_000);

  it('repairs writers when the original migration is already recorded on Citus', async () => {
    await addPreExistingNormalizedSchema(db!);
    const { tenant, otherTenant } = await createTenants();
    await compatibility.up(db!);
    await verifyInvitationWriters(db!, tenant, otherTenant, 'Forward repair', true);
    await verifyShards();
  }, 120_000);

  it('reports a failed NOT NULL shard operation and recovers on retry', async () => {
    const { tenant } = await createTenants();
    await db!('user_invitations').insert({
      tenant, email: '  Citus.Retry@Example.test  ', first_name: 'First', last_name: 'Last',
      token: randomUUID(), expires_at: db!.raw("now() + interval '24 hours'"),
    });
    await db!.transaction(async (trx) => {
      await trx.raw('SET LOCAL citus.enable_unsafe_triggers = on');
      await trx.raw(`
        CREATE FUNCTION test_leave_normalized_email_null() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          NEW.email_normalized := NULL;
          RETURN NEW;
        END
        $$
      `);
      await trx.raw(`
        CREATE TRIGGER test_leave_normalized_email_null BEFORE UPDATE ON user_invitations
        FOR EACH ROW EXECUTE FUNCTION test_leave_normalized_email_null()
      `);
    });

    await expect(migration.up(db!)).rejects.toThrow(/Could not enforce.*NOT NULL on all Citus shards/);
    const column = await db!.raw(`
      SELECT attnotnull FROM pg_attribute
      WHERE attrelid = 'user_invitations'::regclass AND attname = 'email_normalized'
    `);
    expect(column.rows).toEqual([{ attnotnull: false }]);
    await db!.transaction(async (trx) => {
      await trx.raw('SET LOCAL citus.enable_unsafe_triggers = on');
      await trx.raw('DROP TRIGGER test_leave_normalized_email_null ON user_invitations');
    });

    await migration.up(db!);
    expect(await db!('user_invitations').where({ tenant, email_normalized: 'citus.retry@example.test' }).first())
      .toMatchObject({ email: '  Citus.Retry@Example.test  ' });
    await verifyShards();
  }, 120_000);
});
