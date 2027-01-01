import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { knex as knexFactory, type Knex } from 'knex';
import { wireLocalTestDbEnv } from '../../test-utils/dbConfig';

// client_payment_customers is a plain table on CE installs, and may be Citus-local or distributed
// on EE. The Citus cases are registered only in the Citus runtime lane: the Postgres lane rejects skipped tests.
const require = createRequire(import.meta.url);
const migration = require('../../../ee/server/migrations/20261231170000_unique_payment_customer_link.cjs');
const TABLE = 'client_payment_customers';
const INDEX = 'client_payment_customers_external_unique';
const DB_NAME = 'test_db_payment_customer_link_unique';
const isCitus = process.env.TEST_DB_BACKEND === 'citus';
type Shape = 'plain' | 'citus-local' | 'distributed';
const SHAPES: Shape[] = isCitus ? ['plain', 'citus-local', 'distributed'] : ['plain'];
// Citus names a shard's index `<name>_<shardid>`.
const VIOLATION = { code: '23505', constraint: expect.stringMatching(new RegExp(`^${INDEX}(_\\d+)?$`)) };

let root: Knex;
let db: Knex;

function connection(database: string) {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER_ADMIN || 'postgres',
    password: process.env.DB_PASSWORD_ADMIN || 'postpass123',
    database,
  };
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  root = knexFactory({ client: 'pg', connection: connection('postgres'), pool: { min: 0, max: 1 } });
  await root.raw('DROP DATABASE IF EXISTS ?? WITH (FORCE)', [DB_NAME]);
  await root.raw('CREATE DATABASE ??', [DB_NAME]);
  db = knexFactory({ client: 'pg', connection: connection(DB_NAME), pool: { min: 1, max: 4 } });
  if (isCitus) {
    await db.raw('CREATE EXTENSION IF NOT EXISTS citus');
    await db.raw('ALTER DATABASE ?? SET citus.shard_count = 4', [DB_NAME]);
    await db.raw('SET citus.shard_count = 4');
    await db.raw("SELECT citus_set_coordinator_host('localhost', 5432)");
    await db.raw("SELECT citus_set_node_property('localhost', 5432, 'shouldhaveshards', true)");
  }
}, 120_000);

afterAll(async () => {
  await db?.destroy().catch(() => undefined);
  await root?.raw('DROP DATABASE IF EXISTS ?? WITH (FORCE)', [DB_NAME]).catch(() => undefined);
  await root?.destroy().catch(() => undefined);
});

const tenantA = randomUUID();
const tenantB = randomUUID();

const link = (values: Record<string, unknown> = {}) => ({
  tenant: tenantA, mapping_id: randomUUID(), client_id: randomUUID(), billing_profile_id: randomUUID(),
  provider_type: 'stripe', external_customer_id: 'cus_shared', ...values,
});

async function createTable() {
  await db.raw(`CREATE TABLE ${TABLE} (
    tenant uuid NOT NULL, mapping_id uuid NOT NULL, client_id uuid NOT NULL, billing_profile_id uuid NOT NULL,
    provider_type varchar(50) NOT NULL, external_customer_id varchar(255) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (tenant, mapping_id))`);
}

async function shapeTable(shape: Shape) {
  if (shape === 'citus-local') await db.raw('SELECT citus_add_local_table_to_metadata(?)', [TABLE]);
  if (shape === 'distributed') await db.raw("SELECT create_distributed_table(?, 'tenant')", [TABLE]);
}

const rows = () => db(TABLE).select('*').orderBy(['tenant', 'mapping_id']);

async function indexState() {
  const { rows: found } = await db.raw(
    'SELECT indisvalid, indisunique FROM pg_index WHERE indexrelid = to_regclass(?)', [INDEX]);
  return found[0];
}

describe.each(SHAPES)('unique payment customer link migration on a %s table', (shape) => {
  beforeEach(createTable);
  afterEach(async () => { await db.raw(`DROP TABLE IF EXISTS ${TABLE}`); });

  it('has the table shape under test', async () => {
    if (!isCitus) return;
    await shapeTable(shape);
    const { rows: found } = await db.raw('SELECT partmethod FROM pg_dist_partition WHERE logicalrelid = ?::regclass', [TABLE]);
    expect(found.map((row: any) => row.partmethod)).toEqual(
      { plain: [], 'citus-local': ['n'], distributed: ['h'] }[shape]);
  });

  it('keeps every row, enforces one profile per customer, and can be rerun and reversed', async () => {
    expect(migration.config).toEqual({ transaction: false });
    await db(TABLE).insert([
      link(),
      link({ tenant: tenantB }),
      link({ provider_type: 'paypal' }),
      link({ external_customer_id: 'cus_other' }),
    ]);
    await shapeTable(shape);
    const before = await rows();

    await migration.up(db);
    await migration.up(db);

    expect(await rows()).toEqual(before);
    expect(await indexState()).toEqual({ indisvalid: true, indisunique: true });
    await expect(db(TABLE).insert(link())).rejects.toMatchObject(VIOLATION);

    await migration.down(db);
    await migration.down(db);
    expect(await indexState()).toBeUndefined();
    await migration.up(db);
    await expect(db(TABLE).insert(link())).rejects.toMatchObject(VIOLATION);
  }, 120_000);

  it('names every duplicate link and changes nothing', async () => {
    const duplicates = [
      link(), link(), link(),
      link({ tenant: tenantB, external_customer_id: 'cus_second' }),
      link({ tenant: tenantB, external_customer_id: 'cus_second' }),
    ];
    await db(TABLE).insert([...duplicates, link({ external_customer_id: 'cus_single' })]);
    await shapeTable(shape);
    const before = await rows();

    const error: Error = await migration.up(db).then(() => { throw new Error('expected a failure'); }, (e: Error) => e);

    expect(error.message).toContain('2 payment customer(s)');
    expect(error.message).toContain('No links were changed or deleted');
    for (const row of duplicates) {
      for (const id of [row.tenant, row.external_customer_id, row.mapping_id, row.client_id, row.billing_profile_id]) {
        expect(error.message).toContain(id);
      }
    }
    expect(error.message).not.toContain('cus_single');
    expect(await rows()).toEqual(before);
    expect(await indexState()).toBeUndefined();
  }, 120_000);

  it('reports a duplicate written during the build, and repairs the invalid index on rerun', async () => {
    const first = link();
    const second = link();
    await db(TABLE).insert(first);
    await shapeTable(shape);
    // Slip the duplicate in between the check and the index build.
    const racing = new Proxy(db, {
      get: (target, property) => (property !== 'raw' ? Reflect.get(target, property) : async (sql: string, bindings?: any) => {
        if (/CREATE UNIQUE INDEX/.test(sql)) await target(TABLE).insert(second);
        return bindings === undefined ? target.raw(sql) : target.raw(sql, bindings);
      }),
    });

    await expect(migration.up(racing)).rejects.toThrow(new RegExp(`${second.mapping_id}[\\s\\S]*No links were changed`));
    expect(await rows()).toHaveLength(2);
    expect((await indexState())?.indisvalid).not.toBe(true);

    await db(TABLE).where({ tenant: tenantA, mapping_id: second.mapping_id }).del();
    await migration.up(db);
    expect(await indexState()).toEqual({ indisvalid: true, indisunique: true });
    await expect(db(TABLE).insert(link())).rejects.toMatchObject(VIOLATION);
  }, 120_000);
});

if (isCitus) describe('unique payment customer link migration with rows left in the coordinator heap', () => {
  beforeEach(createTable);
  afterEach(async () => { await db.raw(`DROP TABLE IF EXISTS ${TABLE}`); });

  it('ignores a duplicate that only survives in the hidden pre-distribution copy', async () => {
    const kept = link();
    const removed = link();
    await db(TABLE).insert([kept, removed]);
    await shapeTable('distributed');
    await db(TABLE).where({ tenant: tenantA, mapping_id: removed.mapping_id }).del();
    const heapBytes = async () => Number((await db.raw('SELECT pg_relation_size(?::regclass) AS bytes', [TABLE])).rows[0].bytes);
    expect(await heapBytes()).toBeGreaterThan(0);

    await migration.up(db);

    expect(await heapBytes()).toBe(0);
    expect((await rows()).map((row: any) => row.mapping_id)).toEqual([kept.mapping_id]);
    expect(await indexState()).toEqual({ indisvalid: true, indisunique: true });
  }, 120_000);
});
