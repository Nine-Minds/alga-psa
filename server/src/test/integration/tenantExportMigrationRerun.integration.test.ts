import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

const migration = createRequire(import.meta.url)('../../../migrations/20261208090000_create_tenant_export_tables.cjs');

let db: Knex;
beforeAll(async () => { db = await createTestDbConnection(); }, 600_000);
afterAll(async () => { if (db) { await migration.up(db); await db.destroy(); } });

/** The migration's connection, gone after it has run `limit` statements. */
function stoppingAfter(limit: number): { knex: Knex; ran: () => number } {
  let ran = 0;
  const knex = new Proxy(db, {
    get(target, property, receiver) {
      if (property !== 'raw') return Reflect.get(target, property, receiver);
      return async (...args: Parameters<Knex['raw']>) => {
        if (ran >= limit) throw new Error('connection lost');
        ran += 1;
        return target.raw(...args);
      };
    },
  });
  return { knex, ran: () => ran };
}

async function shape() {
  const tables = ['tenant_export_jobs', 'tenant_export_downloads'];
  const { rows: columns } = await db.raw(
    `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY(?) ORDER BY 1, 2`, [tables]);
  const { rows: constraints } = await db.raw(
    `SELECT conrelid::regclass::text AS on_table, conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid = ANY(?::regclass[]) AND contype <> 'n' ORDER BY 1, 2`, [tables]);
  const { rows: indexes } = await db.raw(
    `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = ANY(?) ORDER BY 1`, [tables]);
  return { columns, constraints, indexes };
}

describe('tenant export migration', () => {
  it('finishes the same schema from a stop after any of its statements', async () => {
    await migration.down(db);
    const whole = stoppingAfter(Number.POSITIVE_INFINITY);
    await migration.up(whole.knex);
    const expected = await shape();
    const statements = whole.ran();
    expect(expected.constraints.map((row: { conname: string }) => row.conname)).toContain('tenant_export_jobs_state_check');
    expect(expected.indexes.map((row: { indexname: string }) => row.indexname)).toContain('tenant_export_jobs_active_uk');
    expect(statements).toBeGreaterThan(8);

    for (let stop = 0; stop < statements; stop += 1) {
      await migration.down(db);
      await expect(migration.up(stoppingAfter(stop).knex), `stop after ${stop}`).rejects.toThrow('connection lost');
      await migration.up(db);
      expect(await shape(), `re-run after ${stop}`).toEqual(expected);
    }
    // And a complete one changes nothing.
    await migration.up(db);
    expect(await shape()).toEqual(expected);
  }, 120_000);
});
