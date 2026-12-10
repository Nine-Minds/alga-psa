import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';

const migration = require('../../../../migrations/20261210120700_catalog_creation_provenance.cjs');

let db: Knex;

beforeAll(async () => { db = await createTestDbConnection({ recreate: false }); }, 120000);
afterAll(async () => { await db.destroy(); }, 30000);

async function run(interruptedAfterColumn: boolean) {
  return db.transaction(async (trx) => {
    const schema = `catalog_provenance_${randomUUID().replaceAll('-', '')}`;
    await trx.raw(`CREATE SCHEMA ??`, [schema]);
    await trx.raw(`SET LOCAL search_path TO ??, public`, [schema]);
    await trx.schema.createTable('service_catalog', (table) => table.text('service_id').primary());
    await trx('service_catalog').insert([{ service_id: 'legacy-a' }, { service_id: 'legacy-b' }]);
    if (interruptedAfterColumn) {
      // The earlier attempt added the column and backfilled one row before it stopped.
      await trx.schema.alterTable('service_catalog', (table) => table.timestamp('created_at', { useTz: true }).nullable());
      await trx('service_catalog').where({ service_id: 'legacy-a' }).update({ created_at: '1970-01-01T00:00:00.000Z' });
    }

    await migration.up(trx);
    const legacy = await trx('service_catalog').select('service_id', 'created_at').orderBy('service_id');
    const [created] = await trx('service_catalog').insert({ service_id: 'created-after-migration' }).returning('created_at');
    const defaultExpression = await trx.raw(
      "SELECT pg_get_expr(d.adbin, d.adrelid) AS expression FROM pg_attrdef d WHERE d.adrelid = 'service_catalog'::regclass AND d.adnum = (SELECT attnum FROM pg_attribute WHERE attrelid = d.adrelid AND attname = 'created_at')",
    );
    const nullable = await trx.raw(
      "SELECT is_nullable FROM information_schema.columns WHERE table_schema = ? AND table_name = 'service_catalog' AND column_name = 'created_at'",
      [schema],
    );
    return {
      nullable: nullable.rows[0]?.is_nullable ?? null,
      legacyDates: legacy.map((row: any) => [row.service_id, new Date(row.created_at).toISOString()]),
      createdAt: new Date(created.created_at).toISOString(),
      defaultExpression: defaultExpression.rows[0]?.expression ?? null,
    };
  });
}

describe('catalog creation provenance migration retry', () => {
  it('matches a clean run when retried after column creation, and keeps the database default', async () => {
    const clean = await run(false);
    const resumed = await run(true);
    expect(resumed.legacyDates).toEqual(clean.legacyDates);
    expect(resumed.legacyDates.map(([, date]) => date)).toEqual(['1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z']);
    expect(resumed.defaultExpression).toBe(clean.defaultExpression);
    expect(resumed.nullable).toBe('NO');
    expect(clean.nullable).toBe('NO');
    expect(resumed.defaultExpression).toMatch(/now\(\)/i);
    expect(new Date(resumed.createdAt).getTime()).toBeGreaterThan(Date.UTC(1970, 0, 1));
    expect(new Date(resumed.createdAt).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  }, 120000);
});
