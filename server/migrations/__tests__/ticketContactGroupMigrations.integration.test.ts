import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

const require = createRequire(import.meta.url);
type Migration = { up(db: Knex): Promise<void>; down(db: Knex): Promise<void>; config: { transaction: boolean } };
const add: Migration = require('../20261224120000_add_contact_group_id_to_tickets.cjs');
const validate: Migration = require('../20261224120100_validate_tickets_contact_group_fk.cjs');

const FOREIGN_KEY = 'tickets_contact_group_foreign';
const INDEX = 'idx_tickets_tenant_contact_group';

describe('ticket contact group migrations', () => {
  let db: Knex;

  const foreignKey = async () => (await db.raw(`
    SELECT convalidated, confdeltype, pg_get_constraintdef(oid) AS definition FROM pg_constraint
     WHERE conrelid = 'tickets'::regclass AND conname = ?`, [FOREIGN_KEY])).rows[0];
  const index = async () => (await db.raw(`
    SELECT i.indisvalid, pg_get_indexdef(i.indexrelid) AS definition
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = ?`, [INDEX])).rows[0];

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ databaseName: 'ticket_contact_group_migration_test', runSeeds: false });
  }, 300_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('leaves a nullable column, a valid partial index and a validated key without a delete action', async () => {
    const column = (await db('tickets').columnInfo()).contact_group_id;
    expect(column).toMatchObject({ type: 'uuid', nullable: true, defaultValue: null });
    expect(await index()).toMatchObject({ indisvalid: true });
    expect((await index()).definition).toContain('(tenant, contact_group_id) WHERE (contact_group_id IS NOT NULL)');
    expect(await foreignKey()).toMatchObject({
      convalidated: true,
      confdeltype: 'a',
      definition: 'FOREIGN KEY (tenant, contact_group_id) REFERENCES client_portal_visibility_groups(tenant, group_id)',
    });
  });

  it('rolls back, applies the key unvalidated first, and changes nothing when run again', async () => {
    await validate.down(db);
    await add.down(db);
    await add.down(db);
    expect(await db.schema.hasColumn('tickets', 'contact_group_id')).toBe(false);
    expect(await index()).toBeUndefined();
    expect(await foreignKey()).toBeUndefined();
    await validate.up(db);

    await add.up(db);
    expect((await foreignKey()).convalidated).toBe(false);
    await add.up(db);
    await validate.up(db);
    await validate.up(db);
    expect((await foreignKey()).convalidated).toBe(true);
    expect((await index()).indisvalid).toBe(true);
  });

  it('refuses a group that does not exist', async () => {
    const tenant = randomUUID();
    const clientId = randomUUID();
    await db('tenants').insert({ tenant, client_name: 'Ticket group', email: `${tenant}@example.com` });
    await db('clients').insert({ tenant, client_id: clientId, client_name: 'Ticket group' });
    try {
      await expect(db('tickets').insert({
        tenant, ticket_id: randomUUID(), ticket_number: 'G-1', title: 'Group', client_id: clientId, contact_group_id: randomUUID(),
      })).rejects.toMatchObject({ code: '23503', constraint: FOREIGN_KEY });
    } finally {
      await db('clients').where({ tenant }).del();
      await db('tenants').where({ tenant }).del();
    }
  });

  it('run outside a transaction', () => {
    expect(add.config).toEqual({ transaction: false });
    expect(validate.config).toEqual({ transaction: false });
  });
});
