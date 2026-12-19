import { afterAll, beforeAll, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const require = createRequire(import.meta.url);
const retention = require('../20261219090000_telephony_media_retention.cjs');
const index = require('../20261219090100_index_telephony_call_artifact_documents.cjs');
const ledger = require('../20261219100000_align_call_ledger_clients.cjs');
const database = `telephony_media_${randomUUID().replaceAll('-', '')}`;
let admin: Knex;
let db: Knex;

beforeAll(async () => {
  const connect = (name: string) => knex({ client: 'pg', connection: {
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: name,
    user: process.env.DB_USER_ADMIN, password: process.env.DB_PASSWORD_ADMIN,
  }, pool: { min: 0, max: 1 } });
  admin = connect('postgres');
  await admin.raw('CREATE DATABASE ??', [database]);
  db = connect(database);
  await db.raw('CREATE TABLE zoom_phone_pending_media (tenant uuid NOT NULL, call_id text NOT NULL)');
  await db.raw('CREATE TABLE telephony_call_artifacts (tenant uuid NOT NULL, document_id uuid)');
  await db.raw('CREATE TABLE clients (tenant uuid NOT NULL, client_id uuid NOT NULL, is_inactive boolean, merged_into_client_id uuid)');
  await db.raw('CREATE TABLE interactions (tenant uuid NOT NULL, interaction_id uuid NOT NULL, client_id uuid)');
  await db.raw(`CREATE TABLE telephony_call_records (tenant uuid NOT NULL, call_record_id uuid NOT NULL,
    matched_client_id uuid, interaction_id uuid)`);
  if (process.env.TEST_DB_BACKEND === 'citus') {
    await db.raw('CREATE EXTENSION citus');
    for (const table of ['zoom_phone_pending_media', 'telephony_call_artifacts', 'clients', 'interactions', 'telephony_call_records']) {
      await db.raw("SELECT create_distributed_table(?, 'tenant', shard_count => 4)", [table]);
    }
  }
}, 60_000);

afterAll(async () => {
  await db?.destroy();
  await admin?.raw('DROP DATABASE IF EXISTS ?? WITH (FORCE)', [database]);
  await admin?.destroy();
}, 60_000);

it('starts retention now for existing rows and can be repeated', async () => {
  const before = Date.now();
  await db('zoom_phone_pending_media').insert({ tenant: randomUUID(), call_id: 'existing' });
  await retention.up(db);
  await retention.up(db);
  const { created_at } = await db('zoom_phone_pending_media').first();
  // Allow for clock drift between the test process and the container.
  expect(Math.abs(created_at.getTime() - before)).toBeLessThan(60_000);
  expect(await db.schema.hasColumn('telephony_call_artifacts', 'failure_reason')).toBe(true);
  await retention.down(db);
  await retention.down(db);
  expect(await db.schema.hasColumn('zoom_phone_pending_media', 'created_at')).toBe(false);
  await retention.up(db);
}, 60_000);

it('builds the partial document index once and uses it for a document lookup', async () => {
  expect(index.config).toEqual({ transaction: false });
  await index.up(db);
  await index.up(db);
  const { rows } = await db.raw(`SELECT i.indisvalid, pg_get_indexdef(i.indexrelid) AS definition
    FROM pg_index i WHERE i.indexrelid = to_regclass('idx_telephony_call_artifacts_document')`);
  expect(rows).toHaveLength(1);
  expect(rows[0].indisvalid).toBe(true);
  expect(rows[0].definition).toMatch(/\(tenant, document_id\) WHERE \(document_id IS NOT NULL\)/);

  const tenant = randomUUID();
  await db.raw(`INSERT INTO telephony_call_artifacts
    SELECT ?::uuid, CASE WHEN n % 2 = 0 THEN gen_random_uuid() END FROM generate_series(1, 5000) n`, [tenant]);
  await db.raw('ANALYZE telephony_call_artifacts');
  const plan = await db.raw('EXPLAIN SELECT 1 FROM telephony_call_artifacts WHERE tenant = ?::uuid AND document_id = ?::uuid',
    [tenant, randomUUID()]);
  expect(JSON.stringify(plan.rows)).toContain('idx_telephony_call_artifacts_document');

  await index.down(db);
  await index.down(db);
  await index.up(db);
}, 60_000);

it('repairs ledger clients after old merges and leaves corrected interactions alone', async () => {
  const [tenant, stranger] = [randomUUID(), randomUUID()];
  const [first, middle, last, archived, gone] = Array.from({ length: 5 }, () => randomUUID());
  const client = (client_id: string, is_inactive: boolean, merged_into_client_id: string | null = null) =>
    ({ tenant, client_id, is_inactive, merged_into_client_id });
  await db('clients').insert([
    client(first, true, middle), client(middle, true, last), client(last, false), client(archived, true, gone), client(gone, true),
    // Another tenant can hold the same id without sharing the merge.
    { ...client(first, false), tenant: stranger },
  ]);
  const interaction_id = randomUUID();
  await db('interactions').insert({ tenant, interaction_id, client_id: last });
  const calls = {
    merged: { matched_client_id: first, interaction_id, expected: last },
    unnamed: { matched_client_id: null, interaction_id, expected: last },
    unmatched: { matched_client_id: null, interaction_id: null, expected: null },
    archived: { matched_client_id: archived, interaction_id: null, expected: archived },
    corrected: { matched_client_id: gone, interaction_id, expected: gone },
    stranger: { matched_client_id: first, interaction_id: null, expected: first },
  };
  const rows = Object.entries(calls).map(([name, { expected, ...row }]) =>
    ({ name, expected, row: { ...row, tenant: name === 'stranger' ? stranger : tenant, call_record_id: randomUUID() } }));
  await db('telephony_call_records').insert(rows.map(({ row }) => row));
  await ledger.up(db);
  await ledger.up(db);
  for (const { name, expected, row } of rows) {
    const { matched_client_id } = await db('telephony_call_records')
      .where({ tenant: row.tenant, call_record_id: row.call_record_id }).first();
    expect(matched_client_id, name).toBe(expected);
  }
}, 60_000);

it('repairs more calls than fit in one page', async () => {
  const [tenant, merged, target, named, nameless] = Array.from({ length: 5 }, () => randomUUID());
  await db('clients').insert([
    { tenant, client_id: merged, is_inactive: true, merged_into_client_id: target },
    { tenant, client_id: target, is_inactive: false, merged_into_client_id: null },
  ]);
  await db('interactions').insert([
    { tenant, interaction_id: named, client_id: target },
    { tenant, interaction_id: nameless, client_id: null },
  ]);
  const add = (count: number, matched_client_id: string | null, interaction_id: string | null) =>
    db.raw(`INSERT INTO telephony_call_records (tenant, call_record_id, matched_client_id, interaction_id)
      SELECT ?::uuid, gen_random_uuid(), ?::uuid, ?::uuid FROM generate_series(1, ?::int)`,
    [tenant, matched_client_id, interaction_id, count]);
  await add(1100, merged, null);
  await add(600, null, named);
  // Never repairable: these must not stall the paging.
  await add(600, null, nameless);
  await ledger.up(db);
  const count = async (where: object) =>
    Number((await db('telephony_call_records').where({ tenant, ...where }).count('* as n').first())!.n);
  expect(await count({ matched_client_id: target })).toBe(1700);
  expect(await count({ matched_client_id: null, interaction_id: nameless })).toBe(600);
  expect(await count({})).toBe(2300);
}, 60_000);
