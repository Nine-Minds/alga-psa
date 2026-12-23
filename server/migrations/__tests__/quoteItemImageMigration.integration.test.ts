import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import knexFactory, { type Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

// quote_items.image_document_id / image_file_id / image_hidden, the partial index and the product
// pages layout (20261218160000..160300): run again, and run after stopping halfway.

const require = createRequire(import.meta.url);
type Migration = { up: (knex: Knex) => Promise<void>; down: (knex: Knex) => Promise<void> };
const load = (file: string): Migration => require(path.resolve(__dirname, '..', file));
const columns = load('20261218160000_add_image_to_quote_items.cjs');
const index = load('20261218160100_index_quote_items_image_file.cjs');
const layout = load('20261218160200_add_product_pages_standard_quote_template.cjs');
const hidden = load('20261218160300_add_image_hidden_to_quote_items.cjs');

const INDEX = 'quote_items_tenant_image_file_idx';
const LAYOUT = { standard_quote_document_template_code: 'standard-quote-product-pages' };
let db: Knex;

const indexIsValid = async (): Promise<boolean | undefined> =>
  (await db.raw('SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass(?)', [INDEX])).rows[0]?.indisvalid;
const hasColumns = () => Promise.all(
  ['image_document_id', 'image_file_id', 'image_hidden'].map((column) => db.schema.hasColumn('quote_items', column)));

async function up(): Promise<void> {
  for (const migration of [columns, index, layout, hidden]) await migration.up(db);
}
async function expectApplied(): Promise<void> {
  expect(await hasColumns()).toEqual([true, true, true]);
  expect(await indexIsValid()).toBe(true);
  expect(await db('standard_quote_document_templates').where(LAYOUT)).toHaveLength(1);
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
}, 300_000);

afterAll(async () => {
  if (!db) return;
  await up().catch(() => undefined);
  await db.destroy();
});

describe('quote line image migrations', () => {
  it('are applied, and a second run changes nothing', async () => {
    await expectApplied();
    const before = await db('standard_quote_document_templates').where(LAYOUT).first('template_id', 'templateAst');
    await up();
    await expectApplied();
    expect(await db('standard_quote_document_templates').where(LAYOUT).first('template_id', 'templateAst')).toEqual(before);
  });

  it('finish after a run that stopped with one column and an invalid index', async () => {
    await db.schema.alterTable('quote_items', (t) => { t.dropColumn('image_document_id'); });
    // Only the superuser can fake what an interrupted CREATE INDEX CONCURRENTLY leaves behind.
    const connection = db.client.config.connection as Knex.PgConnectionConfig;
    const admin = knexFactory({
      client: 'pg',
      connection: { ...connection, user: process.env.DB_USER_ADMIN || 'postgres', password: process.env.DB_PASSWORD_ADMIN },
    });
    try {
      await admin.raw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass('${INDEX}')`);
    } finally {
      await admin.destroy();
    }
    expect(await hasColumns()).toEqual([false, true, true]);
    expect(await indexIsValid()).toBe(false);
    await up();
    await expectApplied();
  });

  it('roll back and apply again', async () => {
    for (const migration of [hidden, layout, index, columns]) await migration.down(db);
    expect(await hasColumns()).toEqual([false, false, false]);
    expect(await indexIsValid()).toBeUndefined();
    await up();
    await expectApplied();
  });
});
