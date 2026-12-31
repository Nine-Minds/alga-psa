import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

// Behavioral DB test for adding realm to the external-link identity, on a database that already holds
// links. The suite leaves both indexes in their migrated shape.

const require = createRequire(import.meta.url);
const MIGRATION_PATH = path.resolve(__dirname, '../20261229150000_external_link_identity_includes_realm.cjs');

const LINKS = 'external_entity_links';
const IDENTITY_INDEX = 'external_entity_links_external_unique';
const REFERENCE_INDEX = 'external_entity_links_reference_unique';
const INDEXES = [IDENTITY_INDEX, REFERENCE_INDEX];

let db: Knex;
let migration: { up: (knex: Knex) => Promise<void>; down: (knex: Knex) => Promise<void> };
let tenant: string;
let clientId: string;

interface LinkOptions {
  ticket?: string;
  entity?: string;
  entityType?: 'ticket' | 'comment';
  relationship?: 'origin' | 'mirror' | 'reference';
  externalId?: string;
  parent?: string | null;
  realm?: string | null;
}

async function makeTicket(): Promise<string> {
  const ticketId = randomUUID();
  await db('tickets').insert({
    tenant, ticket_id: ticketId, ticket_number: `REALM-${ticketId.slice(0, 8)}`, title: 'Realm identity',
    client_id: clientId, entered_at: db.fn.now(), updated_at: db.fn.now(),
  });
  return ticketId;
}

async function insertLink(options: LinkOptions = {}): Promise<string> {
  const ticketId = options.ticket ?? (await makeTicket());
  const linkId = randomUUID();
  await db(LINKS).insert({
    tenant, link_id: linkId, ticket_id: ticketId, entity_id: options.entity ?? ticketId,
    entity_type: options.entityType ?? 'ticket', system: 'jira', external_id: options.externalId ?? 'OPS-1',
    external_parent_id: options.parent ?? null, realm: options.realm ?? null,
    relationship: options.relationship ?? 'mirror',
  });
  return linkId;
}

async function indexes(): Promise<Record<string, { oid: number; definition: string; valid: boolean }>> {
  const { rows } = await db.raw(
    `SELECT c.relname AS name, i.indexrelid::int AS oid, pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid AS valid
     FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = ?::regclass AND c.relname LIKE 'external_entity_links_%_unique%'`,
    [LINKS]
  );
  return Object.fromEntries(rows.map(({ name, ...row }: any) => [name, row]));
}

const duplicate = { code: '23505' };

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  migration = require(MIGRATION_PATH);
  tenant = randomUUID();
  await db('tenants').insert({
    tenant, client_name: 'Realm identity', email: `realm-${tenant.slice(0, 8)}@example.com`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  clientId = randomUUID();
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'Realm identity' });
}, 300_000);

beforeEach(async () => {
  await db(LINKS).where({ tenant }).del();
  await migration.up(db);
});

afterAll(async () => {
  if (!db) return;
  await db(LINKS).where({ tenant }).del();
  await db('tickets').where({ tenant }).del();
  await db('clients').where({ tenant }).del();
  await db('tenants').where({ tenant }).del();
  await migration.up(db);
  await db.destroy();
});

describe('external link identity includes realm (DB-backed)', () => {
  it('up keeps every existing link and adds the realm to both keys', async () => {
    await migration.down(db);
    for (const name of INDEXES) expect((await indexes())[name].definition).not.toMatch(/realm/);

    const ticket = await makeTicket();
    const comment = randomUUID();
    await insertLink({ ticket, relationship: 'origin', externalId: 'A', realm: 'one' });
    await insertLink({ ticket, relationship: 'mirror', externalId: 'B', parent: 'EPIC' });
    await insertLink({ ticket, relationship: 'reference', externalId: 'A', realm: 'one' });
    await insertLink({ ticket, relationship: 'reference', externalId: 'C' });
    await insertLink({ relationship: 'reference', externalId: 'C' });
    await insertLink({ ticket, entity: comment, entityType: 'comment', relationship: 'mirror', externalId: 'A', realm: 'one', parent: 'A' });
    // The defect: under the old key the second site is refused.
    await expect(insertLink({ externalId: 'A', realm: 'two' })).rejects.toMatchObject(duplicate);
    const before = await db(LINKS).where({ tenant }).orderBy('link_id');

    await migration.up(db);

    expect(await db(LINKS).where({ tenant }).orderBy('link_id')).toEqual(before);
    const after = await indexes();
    expect(Object.keys(after).filter((name) => name.endsWith('_swap'))).toEqual([]);
    for (const name of INDEXES) {
      expect(after[name]).toMatchObject({ valid: true, definition: expect.stringMatching(/UNIQUE.*COALESCE\(realm/) });
    }
    await insertLink({ externalId: 'A', realm: 'two' });
  });

  it.each(['origin', 'mirror'] as const)('accepts one %s record per site and refuses the same site', async (relationship) => {
    await insertLink({ relationship, realm: 'one' });
    await insertLink({ relationship, realm: 'two' });
    await expect(insertLink({ relationship, realm: 'one' })).rejects.toMatchObject(duplicate);
    // Compared exactly as typed.
    await insertLink({ relationship, realm: 'One' });
  });

  it('treats a missing and an empty realm as the same site', async () => {
    await insertLink({ realm: null });
    await expect(insertLink({ realm: '' })).rejects.toMatchObject(duplicate);
  });

  it('lets one ticket cite the same id on two sites, once each', async () => {
    const ticket = await makeTicket();
    await insertLink({ ticket, relationship: 'reference', realm: 'one' });
    await insertLink({ ticket, relationship: 'reference', realm: 'two' });
    await expect(insertLink({ ticket, relationship: 'reference', realm: 'two' })).rejects.toMatchObject(duplicate);
  });

  it('rerunning up touches nothing', async () => {
    const before = await indexes();
    await migration.up(db);
    expect(await indexes()).toEqual(before);
  });

  it('completes a swap interrupted between dropping the old index and renaming the new one', async () => {
    await db.raw(`ALTER INDEX ${IDENTITY_INDEX} RENAME TO ${IDENTITY_INDEX}_swap`);
    const staged = (await indexes())[`${IDENTITY_INDEX}_swap`].oid;
    await migration.up(db);
    const after = await indexes();
    expect(after[IDENTITY_INDEX].oid).toBe(staged);
    expect(after).not.toHaveProperty(`${IDENTITY_INDEX}_swap`);
  });

  it('rebuilds a staging index left by a failed build or by the opposite direction', async () => {
    await migration.down(db);
    await db.raw(`CREATE UNIQUE INDEX ${REFERENCE_INDEX}_swap ON ${LINKS}
      (tenant, entity_type, entity_id, system, external_id, COALESCE(external_parent_id, '')) WHERE relationship = 'reference'`);
    // A concurrent build that hits a duplicate leaves an invalid index behind.
    await insertLink({ realm: 'one', relationship: 'reference' });
    await insertLink({ realm: 'one', relationship: 'reference' });
    await expect(db.raw(`CREATE UNIQUE INDEX CONCURRENTLY ${IDENTITY_INDEX}_swap ON ${LINKS} (tenant, external_id)`))
      .rejects.toMatchObject(duplicate);
    expect((await indexes())[`${IDENTITY_INDEX}_swap`].valid).toBe(false);

    await migration.up(db);

    const after = await indexes();
    expect(Object.keys(after).filter((name) => name.endsWith('_swap'))).toEqual([]);
    for (const name of INDEXES) {
      expect(after[name]).toMatchObject({ valid: true, definition: expect.stringMatching(/COALESCE\(realm/) });
    }
  });

  it.each(['mirror', 'reference'] as const)('down refuses while %s links differ only by site, deleting nothing', async (relationship) => {
    const ticket = await makeTicket();
    await insertLink({ ticket, relationship, realm: 'one' });
    await insertLink({ ticket, relationship, realm: 'two' });
    const before = await indexes();

    await expect(migration.down(db)).rejects.toThrow(/No links were deleted/);

    expect(await indexes()).toEqual(before);
    expect(await db(LINKS).where({ tenant })).toHaveLength(2);
  });
});
