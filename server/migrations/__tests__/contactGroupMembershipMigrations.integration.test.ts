import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

const require = createRequire(import.meta.url);
type Migration = { up(db: Knex): Promise<void>; down(db: Knex): Promise<void>; config: { transaction: boolean } };
const create: Migration = require('../20261224090000_create_client_portal_visibility_group_contacts.cjs');
const drop: Migration = require('../20261224090100_drop_contacts_portal_visibility_group_id.cjs');

const MEMBERSHIPS = 'client_portal_visibility_group_contacts';
const COLUMN = 'portal_visibility_group_id';

describe('contact group membership migrations', () => {
  let db: Knex;
  let tenant: string;
  const ids = { client: '', other: '', groupA: '', groupB: '', foreign: '', inA: '', inB: '', none: '', mismatched: '' };

  const memberships = async () => (await db(MEMBERSHIPS).where({ tenant }).select('group_id', 'contact_name_id'))
    .map((row) => `${row.contact_name_id}:${row.group_id}`).sort();
  const copied = () => [`${ids.inA}:${ids.groupA}`, `${ids.inB}:${ids.groupB}`].sort();
  const assignment = async (contact: string) =>
    (await db('contacts').where({ tenant, contact_name_id: contact }).first(COLUMN))[COLUMN];
  const legacyFks = async () => (await db.raw(`
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'contacts'::regclass AND contype = 'f'
       AND confrelid = 'client_portal_visibility_groups'::regclass`)).rows;

  beforeAll(async () => {
    wireLocalTestDbEnv();
    // The harness has applied both migrations; every case starts from the state before them.
    db = await createTestDbConnection({ databaseName: 'contact_group_membership_migration_test', runSeeds: false });
  }, 300_000);

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await drop.down(db);
    await create.down(db);
    await db.raw(`ALTER TABLE contacts ADD CONSTRAINT client_portal_contacts_visibility_group_fkey
      FOREIGN KEY (tenant, ${COLUMN}) REFERENCES client_portal_visibility_groups (tenant, group_id)`);

    tenant = randomUUID();
    for (const key of Object.keys(ids) as Array<keyof typeof ids>) ids[key] = randomUUID();
    await db('tenants').insert({ tenant, client_name: 'Group migration', email: `${tenant}@example.com` });
    await db('clients').insert([ids.client, ids.other].map((client_id) => ({ tenant, client_id, client_name: client_id })));
    await db('client_portal_visibility_groups').insert([
      [ids.groupA, ids.client], [ids.groupB, ids.client], [ids.foreign, ids.other],
    ].map(([group_id, client_id]) => ({ tenant, group_id, client_id, name: group_id })));
    await db('contacts').insert(([
      [ids.inA, ids.groupA], [ids.inB, ids.groupB], [ids.none, null], [ids.mismatched, ids.foreign],
    ] as const).map(([contact_name_id, group]) => ({
      tenant, contact_name_id, client_id: ids.client, full_name: contact_name_id, email: `${contact_name_id}@example.com`, [COLUMN]: group,
    })));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (await db.schema.hasColumn('contacts', COLUMN)) {
      await create.up(db);
      await drop.up(db);
    }
    for (const table of [MEMBERSHIPS, 'contacts', 'client_portal_visibility_groups', 'clients', 'tenants']) {
      await db(table).where({ tenant }).del();
    }
  });

  afterAll(async () => {
    await db?.destroy();
  });

  it('gives every assigned contact exactly its one membership and skips a group of another client', async () => {
    await create.up(db);
    expect(await memberships()).toEqual(copied());
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`tenant ${tenant}: 1 assignment(s)`));
    // The column is still there for the code that is running while this migration does.
    expect(await assignment(ids.inA)).toBe(ids.groupA);

    await create.up(db);
    expect(await memberships()).toEqual(copied());
  });

  it('keys memberships by tenant, group and contact and removes them with either side', async () => {
    await create.up(db);
    await expect(db(MEMBERSHIPS).insert({ tenant, group_id: ids.groupA, contact_name_id: ids.inA })).rejects.toMatchObject({ code: '23505' });
    await expect(db(MEMBERSHIPS).insert({ tenant, group_id: randomUUID(), contact_name_id: ids.inA })).rejects.toMatchObject({ code: '23503' });
    await drop.up(db);
    await db('contacts').where({ tenant, contact_name_id: ids.inA }).del();
    await db('client_portal_visibility_groups').where({ tenant, group_id: ids.groupB }).del();
    expect(await memberships()).toEqual([]);
  });

  it('drops the column with its foreign key, and does nothing when run again', async () => {
    await create.up(db);
    await drop.up(db);
    expect(await db.schema.hasColumn('contacts', COLUMN)).toBe(false);
    expect(await legacyFks()).toEqual([]);
    expect(await memberships()).toEqual(copied());

    await drop.up(db);
    await create.up(db);
    expect(await memberships()).toEqual(copied());
  });

  it('keeps the column and its foreign key while an assignment has no membership', async () => {
    await create.up(db);
    await db(MEMBERSHIPS).where({ tenant, contact_name_id: ids.inB }).del();

    await expect(drop.up(db)).rejects.toThrow(/1 assignment\(s\) of tenant .* have no row/);
    expect(await assignment(ids.inB)).toBe(ids.groupB);
    expect(await legacyFks()).toHaveLength(1);

    await create.up(db);
    await drop.up(db);
    expect(await db.schema.hasColumn('contacts', COLUMN)).toBe(false);
  });

  it('gives the column back on rollback, filled only where a contact is in one group', async () => {
    await create.up(db);
    await drop.up(db);
    await db(MEMBERSHIPS).insert({ tenant, group_id: ids.groupB, contact_name_id: ids.inA });

    await drop.down(db);
    expect(await assignment(ids.inA)).toBeNull();
    expect(await assignment(ids.inB)).toBe(ids.groupB);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('1 contact(s) in several groups left empty'));
  });
});

describe('contact group membership migrations: shape', () => {
  it('run outside a transaction, distribution and the lock-bounded drop open their own', () => {
    expect(create.config).toEqual({ transaction: false });
    expect(drop.config).toEqual({ transaction: false });
  });
});
