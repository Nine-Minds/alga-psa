import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

/**
 * S41 / F064: 20261213120000_add_assets_requestable.cjs adds `assets.requestable`
 * (BOOLEAN NOT NULL DEFAULT false), is idempotent, and rolls back cleanly.
 */

const require = createRequire(import.meta.url);
type Migration = { up: (knex: Knex) => Promise<void>; down: (knex: Knex) => Promise<void> };

const migration: Migration = require(
  path.resolve(__dirname, '../20261213120000_add_assets_requestable.cjs'),
);

let db: Knex;

async function readColumn() {
  const { rows } = await db.raw(
    `SELECT data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_name = 'assets' AND column_name = 'requestable'`,
  );
  return rows[0] as { data_type: string; is_nullable: string; column_default: string } | undefined;
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection({ runSeeds: false });
}, 180_000);

afterAll(async () => {
  // Leave the column in place for other suites sharing this database.
  await migration.up(db);
  await db?.destroy();
});

describe('assets.requestable migration (F064)', () => {
  it('adds a NOT NULL boolean defaulting to false', async () => {
    await migration.up(db);
    const column = await readColumn();
    expect(column?.data_type).toBe('boolean');
    expect(column?.is_nullable).toBe('NO');
    expect(column?.column_default).toBe('false');
  });

  it('is idempotent when run again', async () => {
    await migration.up(db);
    await expect(migration.up(db)).resolves.toBeUndefined();
    expect(await readColumn()).toBeDefined();
  });

  it('rolls back and re-applies cleanly', async () => {
    await migration.up(db);
    await migration.down(db);
    expect(await readColumn()).toBeUndefined();
    await expect(migration.down(db)).resolves.toBeUndefined();
    await migration.up(db);
    expect(await readColumn()).toBeDefined();
  });
});
