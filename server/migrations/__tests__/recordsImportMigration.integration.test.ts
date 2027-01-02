import { afterAll, beforeAll, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

// Runs outside a transaction, so a deploy that stops halfway leaves whatever was done and the next run must finish it.
const require = createRequire(import.meta.url);
const MIGRATION = require(path.resolve(__dirname, '../20261218150000_add_records_import_to_migration_jobs.cjs'));
const TABLES = ['clients', 'migration_job_entities', 'migration_jobs', 'migration_record_outcomes'];
let db: Knex;
let scratch: string;

beforeAll(async () => {
  wireLocalTestDbEnv();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'records-import-migration-'));
  for (const directory of ['migrations', 'seeds']) fs.mkdirSync(path.join(scratch, directory));
  fs.writeFileSync(path.join(scratch, 'migrations', '20261218140000_fixture.cjs'), `exports.config = { transaction: false };
  exports.up = async (knex) => {
    for (const table of ${JSON.stringify(TABLES)}) {
      await knex.raw('CREATE TABLE IF NOT EXISTS ?? (tenant uuid NOT NULL, id uuid NOT NULL, client_name text, PRIMARY KEY (tenant, id))', [table]);
      if (process.env.TEST_DB_BACKEND === 'citus') await knex.raw("SELECT create_distributed_table(?, 'tenant')", [table]);
    }
  };
  exports.down = async () => {};
`);
  db = await createTestDbConnection({
    databaseName: 'test_db_records_import_migration', migrationsDir: path.join(scratch, 'migrations'), seedsDir: path.join(scratch, 'seeds'), runSeeds: false,
  });
}, 300_000);

afterAll(async () => {
  await db?.destroy().catch(() => undefined);
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
});

/** Runs the migration and stops it right after its `stopAfter`-th statement took effect. */
async function runUntil(stopAfter: number): Promise<boolean> {
  let statements = 0;
  const interrupted = {
    raw: async (...args: [string, any?]) => {
      const result = await db.raw(...args);
      statements += 1;
      if (statements === stopAfter) throw new Error('deploy interrupted');
      return result;
    },
  };
  try {
    await MIGRATION.up(interrupted);
    return true;
  } catch (error) {
    if ((error as Error).message !== 'deploy interrupted') throw error;
    return false;
  }
}

async function schema() {
  const columns = await db.raw(`SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
    WHERE table_name = ANY(?) ORDER BY 1, 2`, [TABLES]);
  const indexes = await db.raw(`SELECT c.relname, i.indisvalid, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid::regclass::text = ANY(?) ORDER BY 1`, [TABLES]);
  return { columns: columns.rows, indexes: indexes.rows };
}

it('reaches the same schema from every point it can stop at, and repeats cleanly', async () => {
  await MIGRATION.up(db);
  const complete = await schema();
  expect(complete.columns).toContainEqual(expect.objectContaining({ table_name: 'migration_jobs', column_name: 'records_import', is_nullable: 'YES' }));
  expect(complete.columns).toContainEqual(expect.objectContaining({ column_name: 'updated_count', is_nullable: 'NO', column_default: '0' }));
  expect(complete.indexes).toContainEqual(expect.objectContaining({ relname: 'idx_clients_tenant_lower_name', indisvalid: true }));
  await MIGRATION.up(db);
  expect(await schema()).toEqual(complete);

  let stops = 0;
  for (let stopAfter = 1; ; stopAfter += 1) {
    await MIGRATION.down(db);
    if (await runUntil(stopAfter)) break;
    stops += 1;
    await MIGRATION.up(db);
    expect(await schema(), `stopped after statement ${stopAfter}`).toEqual(complete);
  }
  expect(stops).toBeGreaterThanOrEqual(6);

  // What an interrupted CREATE INDEX CONCURRENTLY leaves behind.
  if (process.env.TEST_DB_BACKEND !== 'citus') {
    const admin = await db.raw('SELECT rolsuper FROM pg_roles WHERE rolname = current_user');
    if (admin.rows[0].rolsuper) {
      await db.raw("UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'idx_clients_tenant_lower_name'::regclass");
      await MIGRATION.up(db);
      expect(await schema()).toEqual(complete);
    }
  }
}, 120_000);
