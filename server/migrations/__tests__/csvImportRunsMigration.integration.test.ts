import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

// The CSV import tables are created outside a transaction, because Citus distributes them in the same
// migration. A deploy that stops halfway therefore leaves whatever was done, and the next run must finish it.
const require = createRequire(import.meta.url);
const MIGRATIONS_DIR = path.resolve(__dirname, '..');
const NAME = '20261217120000_create_csv_import_runs.cjs';
const MIGRATION = require(path.join(MIGRATIONS_DIR, NAME));
const isCitus = process.env.TEST_DB_BACKEND === 'citus';
let db: Knex;
let scratch: string;

beforeAll(async () => {
  wireLocalTestDbEnv();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'csv-import-migration-'));
  fs.mkdirSync(path.join(scratch, 'migrations'));
  fs.mkdirSync(path.join(scratch, 'seeds'));
  fs.writeFileSync(path.join(scratch, 'migrations', '20261217110000_fixture.cjs'), `exports.config = { transaction: false };
  exports.up = async (knex) => {
    await knex.raw('CREATE TABLE IF NOT EXISTS tenants (tenant uuid PRIMARY KEY)');
    if (process.env.TEST_DB_BACKEND === 'citus') await knex.raw("SELECT create_distributed_table('tenants', 'tenant')");
  };
  exports.down = async (knex) => { await knex.schema.dropTableIfExists('tenants'); };
`);
  db = await createTestDbConnection({
    databaseName: 'test_db_csv_import_runs', migrationsDir: path.join(scratch, 'migrations'), seedsDir: path.join(scratch, 'seeds'), runSeeds: false,
  });
}, 300_000);

afterAll(async () => {
  await db?.destroy().catch(() => undefined);
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
});

/** Runs the migration and stops it right after its `stopAfter`-th statement took effect. */
async function runUntil(stopAfter: number): Promise<boolean> {
  let statements = 0;
  const counted = <T>(run: (...args: any[]) => Promise<T>) => async (...args: any[]) => {
    const result = await run(...args);
    statements += 1;
    if (statements === stopAfter) throw new Error('deploy interrupted');
    return result;
  };
  const interrupted = new Proxy(db, {
    get(target, property) {
      if (property === 'raw') {
        // `knex.raw` doubles as a column default inside createTable, so only awaited calls count.
        return (...args: any[]) => {
          const raw = (target as any).raw(...args);
          const then = raw.then.bind(raw);
          raw.then = (resolve: any, reject: any) => counted(() => new Promise((ok, no) => then(ok, no)))().then(resolve, reject);
          return raw;
        };
      }
      if (property === 'schema') {
        const { schema } = target;
        return { hasTable: (name: string) => schema.hasTable(name), createTable: counted((name, build) => schema.createTable(name, build) as any) };
      }
      return (target as any)[property];
    },
  });
  try {
    await MIGRATION.up(interrupted);
    return true;
  } catch (error) {
    if ((error as Error).message !== 'deploy interrupted') throw error;
    return false;
  }
}

async function schemaOf() {
  const tables = ['csv_import_runs', 'csv_import_rows'];
  const constraints = await db.raw(`SELECT conrelid::regclass::text AS t, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE conrelid::regclass::text = ANY(?) ORDER BY 1, 2`, [tables]);
  const indexes = await db.raw('SELECT tablename, indexname, indexdef FROM pg_indexes WHERE tablename = ANY(?) ORDER BY 1, 2', [tables]);
  const columns = await db.raw(`SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
    WHERE table_name = ANY(?) ORDER BY 1, 2`, [tables]);
  const distributed = isCitus
    ? (await db.raw("SELECT logicalrelid::text AS t FROM pg_dist_partition WHERE logicalrelid::text LIKE 'csv_import%' ORDER BY 1")).rows
    : [];
  return { constraints: constraints.rows, indexes: indexes.rows, columns: columns.rows, distributed };
}

describe('CSV import runs migration', () => {
  it('reaches the same schema from every point it can stop at', async () => {
    await MIGRATION.up(db);
    const complete = await schemaOf();
    expect(complete.indexes.map((index: any) => index.indexname)).toContain('csv_import_runs_one_active_uniq');
    expect(complete.constraints.map((constraint: any) => constraint.conname)).toContain('csv_import_rows_run_foreign');
    if (isCitus) expect(complete.distributed.map((row: any) => row.t)).toEqual(['csv_import_rows', 'csv_import_runs']);
    await MIGRATION.up(db);
    expect(await schemaOf()).toEqual(complete);

    let stops = 0;
    for (let stopAfter = 1; ; stopAfter += 1) {
      await MIGRATION.down(db);
      const finished = await runUntil(stopAfter);
      if (finished) break;
      stops += 1;
      await MIGRATION.up(db);
      expect(await schemaOf(), `stopped after statement ${stopAfter}`).toEqual(complete);
    }
    expect(stops).toBeGreaterThan(5);
  }, 120_000);

  it('allows one queued or running import of a kind per tenant, and removes rows with their run', async () => {
    await MIGRATION.up(db);
    const tenant = randomUUID();
    await db('tenants').insert({ tenant });
    const run = (entity_type: string, state: string) => ({ tenant, import_run_id: randomUUID(), entity_type, requested_by: randomUUID(), total_rows: 1, state });
    const first = run('contacts', 'running');
    await db('csv_import_runs').insert(first);
    await db('csv_import_runs').insert(run('clients', 'queued'));
    await db('csv_import_runs').insert(run('contacts', 'completed'));
    await db('csv_import_runs').insert(run('contacts', 'uploading'));
    await expect(db('csv_import_runs').insert(run('contacts', 'queued')).then(() => undefined)).rejects.toMatchObject({ code: '23505' });

    await db('csv_import_rows').insert({ tenant, import_run_id: first.import_run_id, row_index: 0, payload: '{}' });
    await db('csv_import_runs').where({ tenant, import_run_id: first.import_run_id }).delete();
    expect(await db('csv_import_rows').where({ tenant })).toEqual([]);
  });
});
