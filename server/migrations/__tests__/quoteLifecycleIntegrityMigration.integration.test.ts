import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { knex, type Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

const require = createRequire(import.meta.url);
const linkMigration = require('../20261231150000_require_one_live_quote_access_link.cjs');
const snapshotMigration = require('../20261231150100_add_quote_decision_snapshots.cjs');

// Runs against the test database, or against QUOTE_MIGRATION_TEST_URL (for example a Citus one).
// The random schema contains only the tables under test and keeps these migrations away from
// existing application rows.
let db: Knex;
const schema = `quote_migration_${randomUUID().replaceAll('-', '')}`;
const tenant = randomUUID();
const quoteId = randomUUID();

beforeAll(async () => {
  const connection = process.env.QUOTE_MIGRATION_TEST_URL;
  if (connection) {
    db = knex({ client: 'pg', connection });
    return;
  }
  wireLocalTestDbEnv();
  db = await createTestDbConnection({ runSeeds: false });
}, 180_000);

afterAll(async () => {
  if (!db) return;
  try {
    await db.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
  } finally {
    await db.destroy();
  }
});

describe('quote integrity migrations', () => {
  it('T009/T010 deduplicates live links and adds a complete nullable versioned snapshot on both backends', async () => {
    const older = randomUUID();
    const newer = randomUUID();
    await db.raw('CREATE SCHEMA ??', [schema]);
    await db.raw(`
      CREATE TABLE ??.quote_access_links (
        tenant uuid NOT NULL, quote_id uuid NOT NULL, link_id uuid NOT NULL,
        recipient_email text NOT NULL, created_at timestamptz NOT NULL,
        revoked_at timestamptz, revoked_reason text, PRIMARY KEY (tenant, link_id)
      );
      CREATE TABLE ??.quote_decisions (
        tenant uuid NOT NULL, decision_id uuid NOT NULL, PRIMARY KEY (tenant, decision_id)
      )
    `, [schema, schema]);
    const table = () => db('quote_access_links').withSchema(schema);
    await table().insert([
      { tenant, quote_id: quoteId, link_id: older, recipient_email: 'Signer@example.test', created_at: '2026-01-01' },
      { tenant, quote_id: quoteId, link_id: newer, recipient_email: 'signer@example.test', created_at: '2026-02-01' },
    ]);
    const decisions = () => db('quote_decisions').withSchema(schema);
    const legacy = randomUUID();
    await decisions().insert({ tenant, decision_id: legacy });

    const { rows: [{ enabled }] } = await db.raw("SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'citus') AS enabled");
    if (enabled) {
      for (const name of ['quote_access_links', 'quote_decisions']) {
        await db.raw('SELECT create_distributed_table(?::regclass, ?)', [`${schema}.${name}`, 'tenant']);
      }
    }
    for (const migration of [linkMigration, snapshotMigration]) {
      await db.transaction(async (trx) => {
        await trx.raw('SET LOCAL search_path = ??, public', [schema]);
        await migration.up(trx);
      });
    }
    expect(await table().where({ link_id: older }).first()).toMatchObject({ revoked_reason: 'superseded' });
    expect(await table().where({ tenant }).whereNull('revoked_at').pluck('link_id')).toEqual([newer]);
    await expect(table().insert({
      tenant, quote_id: quoteId, link_id: randomUUID(), recipient_email: 'SIGNER@example.test', created_at: '2026-03-01',
    })).rejects.toMatchObject({ code: '23505' });
    expect(await decisions().where({ tenant, decision_id: legacy }).first()).toMatchObject({ snapshot_id: null });
    await expect(decisions().insert({
      tenant, decision_id: randomUUID(), snapshot_id: randomUUID(), snapshot_version: 1,
    })).rejects.toMatchObject({ code: '23514' });
  });
});
