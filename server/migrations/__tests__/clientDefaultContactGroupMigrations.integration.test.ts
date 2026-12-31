import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

const require = createRequire(import.meta.url);
type Migration = { up(db: Knex): Promise<void>; down(db: Knex): Promise<void>; config: { transaction: boolean } };
const groupFlag: Migration = require('../20261228120000_add_client_default_contact_group.cjs');
const boardSetting: Migration = require('../20261228120100_add_use_client_default_contact_group_to_boards.cjs');

const GROUPS = 'client_portal_visibility_groups';
const INDEX = 'ux_client_portal_visibility_groups_client_default';

describe('client default contact group migrations', () => {
  let db: Knex;
  const tenant = randomUUID();
  const clientId = randomUUID();
  const otherClientId = randomUUID();
  const boardId = randomUUID();
  const existingGroup = randomUUID();

  const index = async () => (await db.raw(`
    SELECT i.indisvalid, i.indisunique, pg_get_indexdef(i.indexrelid) AS definition
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = ?`, [INDEX])).rows[0];
  const group = (client_id: string, fields: Record<string, unknown> = {}) =>
    db(GROUPS).insert({ tenant, client_id, name: randomUUID(), ...fields });

  beforeAll(async () => {
    wireLocalTestDbEnv();
    db = await createTestDbConnection({ databaseName: 'client_default_contact_group_migration_test', runSeeds: false });
    await db('tenants').insert({ tenant, client_name: 'Default group', email: `${tenant}@example.com` });
    await db('clients').insert([
      { tenant, client_id: clientId, client_name: 'Acme' },
      { tenant, client_id: otherClientId, client_name: 'Globex' },
    ]);
  }, 300_000);

  afterAll(async () => {
    await db?.destroy();
  });

  it('roll back, apply to existing rows, and change nothing when run again', async () => {
    await boardSetting.down(db);
    await groupFlag.down(db);
    await groupFlag.down(db);
    expect(await db.schema.hasColumn(GROUPS, 'is_client_default')).toBe(false);
    expect(await db.schema.hasColumn('boards', 'use_client_default_contact_group')).toBe(false);
    expect(await index()).toBeUndefined();

    await group(clientId, { group_id: existingGroup });
    await db('boards').insert({ tenant, board_id: boardId, board_name: 'Support' });

    for (let run = 0; run < 2; run += 1) {
      await groupFlag.up(db);
      await boardSetting.up(db);
    }

    expect(await db(GROUPS).where({ tenant, group_id: existingGroup }).first('is_client_default')).toEqual({ is_client_default: false });
    expect(await db('boards').where({ tenant, board_id: boardId }).first('use_client_default_contact_group'))
      .toEqual({ use_client_default_contact_group: true });
    expect(await index()).toMatchObject({ indisvalid: true, indisunique: true });
    expect((await index()).definition).toContain('(tenant, client_id) WHERE is_client_default');
  });

  it('allow one default per client and any number of other groups', async () => {
    await group(clientId, { is_client_default: true });
    await group(otherClientId, { is_client_default: true });
    await group(clientId);
    await expect(group(clientId, { is_client_default: true })).rejects.toMatchObject({ code: '23505', constraint: INDEX });
  });

  it('run outside a transaction', () => {
    expect(groupFlag.config).toEqual({ transaction: false });
    expect(boardSetting.config).toEqual({ transaction: false });
  });
});
