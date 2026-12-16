import { afterAll, beforeAll, expect, it } from 'vitest';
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
const { tables } = require('../../../scripts/lib/citus-shape-manifest.json');
const citus = process.env.TEST_DB_BACKEND === 'citus';
const referenceTables = [
  'countries', 'standard_boards', 'standard_categories', 'standard_invoice_templates',
  'standard_priorities', 'standard_service_types', 'standard_task_types',
  'system_interaction_types', 'tax_rate_thresholds', 'tenant_companies', 'time_period_settings',
];
let db: Knex;
let scratch: string;

beforeAll(async () => {
  wireLocalTestDbEnv();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'citus-shape-'));
  for (const file of fs.readdirSync(chain).filter(name => name.endsWith('.cjs') && name < references)) {
    fs.symlinkSync(path.join(chain, file), path.join(scratch, file));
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

if (citus) {
  it('T002 converts eleven local tables once and clears their parent heaps', async () => {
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
  });

  it('T003 colocates all 82 newly distributed tables with tenants', async () => {
    const distributed = async () => (await db.raw(`
      SELECT table_name::text AS name, distribution_column AS column,
             colocation_id = (SELECT colocationid FROM pg_dist_partition
                               WHERE logicalrelid = 'tenants'::regclass) AS colocated
        FROM citus_tables WHERE citus_table_type = 'distributed'
    `)).rows;
    const before = new Set((await distributed()).map(row => row.name));
    await require(path.join(chain, simple)).up(db);
    const added = (await distributed()).filter(row => !before.has(row.name));
    expect(added).toHaveLength(82);
    for (const { name, column, colocated } of added) {
      expect(tables[name], name).toBe('distributed');
      expect(column, name).toBe('tenant');
      expect(colocated, name).toBe(true);
    }
  }, 120_000);
}
