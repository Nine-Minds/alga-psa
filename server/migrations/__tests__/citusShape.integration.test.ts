import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

const require = createRequire(import.meta.url);
const chain = process.env.TEST_MIGRATIONS_DIR || path.resolve(__dirname, '..');
const references = '20261215120000_convert_reference_tables.cjs';
const simple = '20261215120100_distribute_tenant_tables.cjs';
const special = '20261215120200_distribute_billing_and_interactions.cjs';
const { tables } = require('../../../scripts/lib/citus-shape-manifest.json');
const citus = process.env.TEST_DB_BACKEND === 'citus';
const referenceTables = [
  'countries', 'standard_boards', 'standard_categories', 'standard_invoice_templates',
  'standard_priorities', 'standard_service_types', 'standard_task_types',
  'system_interaction_types', 'tax_rate_thresholds', 'tenant_companies', 'time_period_settings',
];
const triggered = [
  'contract_line_service_fixed_config', 'contract_line_service_rate_tiers',
  'contract_line_service_usage_config', 'contract_line_services', 'interactions', 'usage_tracking',
];
let db: Knex;
let scratch: string;

beforeAll(async () => {
  wireLocalTestDbEnv();
  if (citus) {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'citus-shape-'));
    for (const file of fs.readdirSync(chain).filter(name => name.endsWith('.cjs') && name < references)) {
      fs.symlinkSync(path.join(chain, file), path.join(scratch, file));
    }
  }
  db = await createTestDbConnection({
    databaseName: `${process.env.TEST_DB_NAME || 'test_db'}_shape`,
    migrationsDir: scratch,
    runSeeds: false,
  });
}, 300_000);

afterAll(async () => {
  await db?.destroy();
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
});

async function triggers() {
  return (await db.raw(`
    SELECT tgrelid::regclass::text AS name FROM pg_trigger
     WHERE tgname IN ('billing_semantics_mutation', 'validate_interaction_type_trigger')
       AND tgrelid::regclass::text = ANY(?::text[])
  `, [triggered])).rows.map((row: { name: string }) => row.name).sort();
}

async function checkReferences() {
  const snapshot = async () => (await db.raw(`
    SELECT table_name::text AS name, citus_table_type AS type,
           pg_relation_size(table_name)::int AS bytes, shardid
      FROM citus_tables JOIN pg_dist_shard ON logicalrelid = table_name
     WHERE table_name::text = ANY(?::text[]) ORDER BY 1
  `, [referenceTables])).rows;
  expect(await snapshot()).toEqual([]);
  const migration = require(path.join(chain, references));
  await migration.up(db);
  const converted = await snapshot();
  expect(converted).toEqual(referenceTables.map(name => ({
    name, type: 'reference', bytes: 0, shardid: expect.anything(),
  })));
  await migration.up(db);
  expect(await snapshot()).toEqual(converted);
}

async function checkDistribution(file: string, count: number) {
  const distributed = async (): Promise<{ name: string; column: string; colocated: boolean }[]> => (await db.raw(`
    SELECT table_name::text AS name, distribution_column AS column,
           colocation_id = (SELECT colocationid FROM pg_dist_partition
                             WHERE logicalrelid = 'tenants'::regclass) AS colocated
      FROM citus_tables WHERE citus_table_type = 'distributed'
  `)).rows;
  const before = new Set((await distributed()).map(row => row.name));
  await require(path.join(chain, file)).up(db);
  const added = (await distributed()).filter(row => !before.has(row.name));
  expect(added).toHaveLength(count);
  for (const { name, column, colocated } of added) {
    expect(tables[name], name).toBe('distributed');
    expect(column, name).toBe('tenant');
    expect(colocated, name).toBe(true);
  }
}

if (citus) {
  it('retains local data when a reference conversion registers a local child', async () => {
    const { convertLocalReferenceTables } = require('../utils/citusDistribution.cjs');
    await db.raw('CREATE TABLE shape_parent (id int PRIMARY KEY)');
    await db.raw('CREATE TABLE shape_child (id int PRIMARY KEY REFERENCES shape_parent)');
    await db('shape_parent').insert({ id: 1 });
    await db('shape_child').insert({ id: 1 });
    await convertLocalReferenceTables(db, { tables: ['shape_parent'] });
    expect(await db('shape_child').pluck('id')).toEqual([1]);
    const heap = await db.raw("SELECT pg_relation_size('shape_parent')::int AS bytes");
    expect(heap.rows[0].bytes).toBeGreaterThan(0);
  });

  it('T002–T004 upgrades local data, clears orphans and colocates all 98 tenant tables', async () => {
    const tenant = randomUUID();
    const user_id = randomUUID();
    const interaction_id = randomUUID();
    const service_id = randomUUID();
    await db('tenants').insert({ tenant, client_name: 'Shape', email: 'shape@example.com' });
    await db('users').insert({ tenant, user_id, username: 'shape', email: 'user@example.com', hashed_password: 'unused' });
    const { type_id } = await db('system_interaction_types').first('type_id');
    await db('interactions').insert({ tenant, user_id, type_id, interaction_id });
    await db('marketing_engagements').insert({ tenant, interaction_id });
    await db('contract_line_services').insert({ tenant, contract_line_id: randomUUID(), service_id });
    // Reproduce a legacy dangling service reference without touching other sessions.
    await db.transaction(async trx => {
      await trx.raw('SET LOCAL ROLE ??', [process.env.DB_USER_ADMIN || 'postgres']);
      await trx.raw('SET LOCAL session_replication_role = replica');
      await trx('time_entries').insert({
        tenant, user_id, service_id, work_date: '2026-12-15', work_timezone: 'UTC',
        start_time: '2026-12-15T10:00:00Z', end_time: '2026-12-15T11:00:00Z',
      });
    });
    expect(await triggers()).toEqual(triggered);
    await checkReferences();
    await checkDistribution(simple, 82);
    await checkDistribution(special, 16);
    expect(await triggers()).toEqual([]);
    expect(await db('time_entries').where({ tenant }).pluck('service_id')).toEqual([null]);
    expect(await db('contract_line_services').where({ tenant }).pluck('service_id')).toEqual([service_id]);
    for (const table of ['interactions', 'marketing_engagements']) {
      expect(await db(table).where({ tenant }).pluck('interaction_id')).toEqual([interaction_id]);
    }
    for (const table of ['time_entries', 'contract_line_services', 'interactions']) {
      const { rows } = await db.raw('SELECT pg_relation_size(?::regclass)::int AS bytes', [table]);
      expect(rows[0].bytes, table).toBe(0);
    }
    const keys = await db.raw(`SELECT conname FROM pg_constraint WHERE confdeltype = 'n'
      AND conname IN ('service_types_standard_service_type_id_foreign', 'interaction_types_system_type_id_foreign')`);
    expect(keys.rows).toHaveLength(2);

    // T006: the billing lock migration must still skip every distributed table.
    await require('../20260904130000_billing_semantics_lock.cjs').up(db);
    expect((await db.raw(`SELECT tgname FROM pg_trigger JOIN pg_dist_partition ON logicalrelid = tgrelid
      WHERE partmethod = 'h' AND tgname = 'billing_semantics_mutation'`)).rows).toEqual([]);
  }, 120_000);
} else {
  it('T005 keeps the six triggers and single-column unique keys on PostgreSQL', async () => {
    expect(await triggers()).toEqual(triggered);
    const indexes = await db.raw(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
      AND indexdef LIKE 'CREATE UNIQUE INDEX%' AND indexname IN (
        'time_entries_entry_id_unique', 'contract_templates_template_id_unique',
        'usage_tracking_usage_id_unique', 'tax_components_tax_component_id_idx')`);
    expect(indexes.rows).toHaveLength(4);
  });
}
