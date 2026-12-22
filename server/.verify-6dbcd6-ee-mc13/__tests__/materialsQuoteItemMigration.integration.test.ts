import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import knexFactory, { type Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

// ticket_materials / project_materials.quote_item_id and its partial index (20261217130200,
// 20261217130300): up, up again, an invalid leftover index rebuilt, down and up.

const require = createRequire(import.meta.url);
type Migration = { up: (knex: Knex) => Promise<void>; down: (knex: Knex) => Promise<void> };
const column: Migration = require(path.resolve(__dirname, '../20261217130200_add_quote_item_to_materials.cjs'));
const index: Migration = require(path.resolve(__dirname, '../20261217130300_index_materials_quote_item.cjs'));

const INDEXES = ['ticket_materials_tenant_quote_item_idx', 'project_materials_tenant_quote_item_idx'];
let db: Knex;

async function indexState(name: string): Promise<{ valid: boolean; def: string } | null> {
  const { rows } = await db.raw(
    'SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i WHERE i.indexrelid = to_regclass(?)',
    [name],
  );
  return rows[0] ?? null;
}

async function expectApplied(): Promise<void> {
  for (const table of ['ticket_materials', 'project_materials']) {
    expect(await db.schema.hasColumn(table, 'quote_item_id')).toBe(true);
  }
  for (const name of INDEXES) {
    const state = await indexState(name);
    expect(state?.valid).toBe(true);
    expect(state?.def).toContain('(tenant, quote_item_id)');
    expect(state?.def).toContain('WHERE (quote_item_id IS NOT NULL)');
  }
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
}, 300_000);

afterAll(async () => {
  if (!db) return;
  await column.up(db).catch(() => undefined);
  await index.up(db).catch(() => undefined);
  await db.destroy().catch(() => undefined);
});

describe('materials.quote_item_id migrations (DB-backed)', () => {
  it('applies, and a second run is a no-op', async () => {
    await column.up(db);
    await index.up(db);
    await column.up(db);
    await index.up(db);
    await expectApplied();
  });

  it('rebuilds an invalid index left by an interrupted concurrent build', async () => {
    // A failed CREATE INDEX CONCURRENTLY leaves the name behind with indisvalid = false;
    // marking it so needs the superuser the suite database was bootstrapped with.
    const connection = db.client.config.connection as Knex.PgConnectionConfig;
    const admin = knexFactory({
      client: 'pg',
      connection: { ...connection, user: process.env.DB_USER_ADMIN || 'postgres', password: process.env.DB_PASSWORD_ADMIN },
    });
    try {
      await admin.raw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass('${INDEXES[0]}')`);
    } finally {
      await admin.destroy();
    }
    expect((await indexState(INDEXES[0]))?.valid).toBe(false);
    await index.up(db);
    await expectApplied();
  });

  it('rolls back and re-applies', async () => {
    await index.down(db);
    await column.down(db);
    expect(await db.schema.hasColumn('ticket_materials', 'quote_item_id')).toBe(false);
    expect(await indexState(INDEXES[0])).toBeNull();
    await column.up(db);
    await index.up(db);
    await expectApplied();
  });
});
