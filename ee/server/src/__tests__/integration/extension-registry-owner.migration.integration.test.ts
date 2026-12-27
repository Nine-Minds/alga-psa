import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createTestDbConnection } from '@main-test-utils/dbConfig';

const migration = createRequire(import.meta.url)(
  path.resolve(process.cwd(), 'migrations/20261226230000_scope_extension_registry_entries.cjs'));

const OLD_CONSTRAINT = 'extension_registry_publisher_name_unique';
const TABLES = ['tenant_extension_install', 'extension_bundle', 'extension_version', 'extension_registry'] as const;

let db: Knex;
const tenantA = randomUUID();
const tenantB = randomUUID();

const constraints = async () => (await db.raw(
  `SELECT conname FROM pg_constraint WHERE conrelid = 'extension_registry'::regclass AND contype = 'u'`,
)).rows.map((row: any) => row.conname);

const ownerIndexes = async () => (await db.raw(
  `SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    WHERE i.indrelid = 'extension_registry'::regclass AND c.relname LIKE '%_uidx' ORDER BY 1`,
)).rows;

const owner = async (id: string) => (await db('extension_registry').where({ id }).first('owner_tenant_id')).owner_tenant_id;

async function entry(installs: Array<{ tenant: string; enabled?: boolean }> = [], name = `ext-${randomUUID()}`) {
  const id = randomUUID();
  const versionId = randomUUID();
  await db('extension_registry').insert({ id, publisher: 'Acme', name });
  await db('extension_version').insert({
    id: versionId, registry_id: id, version: '1.0.0', runtime: 'wasm-js@1', main_entry: 'main',
  });
  await db('extension_bundle').insert({ id: randomUUID(), version_id: versionId, content_hash: `sha256:${'a'.repeat(64)}` });
  for (const { tenant, enabled = true } of installs) {
    await db('tenant_extension_install').insert({
      id: randomUUID(), tenant_id: tenant, registry_id: id, version_id: versionId,
      is_enabled: enabled, status: enabled ? 'enabled' : 'disabled',
    });
  }
  return id;
}

beforeAll(async () => {
  const app = await createTestDbConnection();
  const { host, port, database } = app.client.config.connection;
  await app.destroy();
  // The migration changes the table, so it runs as the schema owner.
  db = knexFactory({
    client: 'pg',
    connection: { host, port, database, user: process.env.DB_USER_ADMIN || 'postgres', password: process.env.DB_PASSWORD_ADMIN },
  });
});
// Every test starts on the schema before the migration, without entries.
beforeEach(async () => {
  for (const table of TABLES) await db(table).del();
  await migration.down(db);
});
afterAll(async () => { await db?.destroy(); });

describe('extension registry owner migration', () => {
  it('sets the owner only where exactly one tenant has the entry installed', async () => {
    const one = await entry([{ tenant: tenantA }]);
    const disabled = await entry([{ tenant: tenantB, enabled: false }]);
    const several = await entry([{ tenant: tenantA }, { tenant: tenantB }]);
    const severalWithDisabled = await entry([{ tenant: tenantA }, { tenant: tenantB, enabled: false }]);
    const none = await entry();
    const notATenantId = await entry([{ tenant: 'legacy-tenant' }]);
    const rows = async () => Promise.all(TABLES.slice(0, 3).map((table) => db(table).orderBy('id')));
    const before = await rows();

    await migration.up(db);

    expect(await owner(one)).toBe(tenantA);
    expect(await owner(disabled)).toBe(tenantB);
    for (const id of [several, severalWithDisabled, none, notATenantId]) expect(await owner(id)).toBeNull();
    expect(await rows()).toEqual(before);
  });

  it('reaches every entry when there are more than one batch', async () => {
    const versionId = randomUUID();
    const first = await entry([{ tenant: tenantA }]);
    await db('extension_version').insert({
      id: versionId, registry_id: first, version: '2.0.0', runtime: 'wasm-js@1', main_entry: 'main',
    });
    const ids = Array.from({ length: 1100 }, () => randomUUID());
    await db.batchInsert('extension_registry', ids.map((id) => ({ id, publisher: 'Acme', name: id })), 200);
    await db.batchInsert('tenant_extension_install', ids.map((id) => ({
      id: randomUUID(), tenant_id: tenantB, registry_id: id, version_id: versionId,
    })), 200);

    await migration.up(db);

    expect(await db('extension_registry').whereNull('owner_tenant_id')).toEqual([]);
    expect(await db('extension_registry').where({ owner_tenant_id: tenantB })).toHaveLength(1100);
  });

  it('replaces the constraint with two valid unique indexes', async () => {
    expect(await constraints()).toContain(OLD_CONSTRAINT);
    await migration.up(db);
    expect(await constraints()).toEqual([]);
    expect(await ownerIndexes()).toEqual([
      { name: 'extension_registry_owner_publisher_name_uidx', valid: true },
      { name: 'extension_registry_unowned_publisher_name_uidx', valid: true },
    ]);

    const row = (owner_tenant_id: string | null) => ({ id: randomUUID(), publisher: 'Acme', name: 'widgets', owner_tenant_id });
    await db('extension_registry').insert([row(tenantA), row(tenantB), row(null)]);
    await expect(db('extension_registry').insert(row(tenantA))).rejects.toMatchObject({ code: '23505' });
    await expect(db('extension_registry').insert(row(null))).rejects.toMatchObject({ code: '23505' });
  });

  it('drops the constraint under any name', async () => {
    await db.raw('ALTER TABLE extension_registry RENAME CONSTRAINT ?? TO "Legacy unique"', [OLD_CONSTRAINT]);
    await migration.up(db);
    expect(await constraints()).toEqual([]);
  });

  it('can run again without changing an owner that is set', async () => {
    const claimed = await entry([{ tenant: tenantA }]);
    const shared = await entry([{ tenant: tenantA }, { tenant: tenantB }]);
    await migration.up(db);
    await db('extension_registry').where({ id: claimed }).update({ owner_tenant_id: tenantB });
    const before = await db('extension_registry').orderBy('id');

    await migration.up(db);

    expect(await db('extension_registry').orderBy('id')).toEqual(before);
    expect(await owner(shared)).toBeNull();
    expect((await ownerIndexes()).every((index: any) => index.valid)).toBe(true);
  });

  it('goes back only while publisher and name are still unique', async () => {
    await migration.up(db);
    const row = { publisher: 'Acme', name: 'widgets' };
    await db('extension_registry').insert({ ...row, id: randomUUID(), owner_tenant_id: tenantA });
    const second = randomUUID();
    await db('extension_registry').insert({ ...row, id: second, owner_tenant_id: tenantB });

    await expect(migration.down(db)).rejects.toThrow(/same publisher and name/);
    expect(await owner(second)).toBe(tenantB);
    expect(await ownerIndexes()).toHaveLength(2);

    await db('extension_registry').where({ id: second }).del();
    await migration.down(db);
    expect(await constraints()).toEqual([OLD_CONSTRAINT]);
    expect(await db.schema.hasColumn('extension_registry', 'owner_tenant_id')).toBe(false);
  });
});
