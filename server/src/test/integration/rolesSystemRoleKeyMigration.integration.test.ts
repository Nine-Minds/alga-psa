/**
 * alga-2026-0003730: migration 20261222120000_add_roles_system_role_key against real Postgres.
 *
 * The migration runs with transaction:false (CREATE INDEX CONCURRENTLY), so it cannot run inside
 * the usual rolled-back transaction. It runs in a scratch database with minimal roles /
 * role_permissions tables, dropped afterwards, and never touches the shared `server` database.
 * Admin connection: ADMIN_DB_HOST/PORT/USER, password from DB_PASSWORD_ADMIN (file path or value)
 * or ./secrets/postgres_password. The suite skips when Postgres is unreachable.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import knexFactory, { type Knex } from 'knex';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';

const require = createRequire(import.meta.url);
const migration = require('../../../migrations/20261222120000_add_roles_system_role_key.cjs') as {
  up: (knex: Knex) => Promise<void>;
  config: { transaction: boolean };
};

function adminPassword(): string {
  const candidates = [process.env.DB_PASSWORD_ADMIN, path.resolve(__dirname, '../../../../secrets/postgres_password')];
  for (const c of candidates) {
    if (!c) continue;
    if (existsSync(c)) return readFileSync(c, 'utf8').trim();
    if (c === process.env.DB_PASSWORD_ADMIN && !c.startsWith('/')) return c;
  }
  return '';
}

const conn = (database: string): Knex.Config => ({
  client: 'pg',
  connection: {
    host: process.env.ADMIN_DB_HOST || '127.0.0.1',
    port: Number(process.env.ADMIN_DB_PORT || 5432),
    user: process.env.ADMIN_DB_USER || 'postgres',
    password: adminPassword(),
    database,
  },
  pool: { min: 0, max: 2 },
});

const SCRATCH = `roles_skey_mig_${Date.now()}`;
let admin: Knex | undefined;
let db: Knex;
let available = false;

const indexState = async () =>
  (await db.raw(
    `SELECT i.indisvalid AS valid, i.indisready AS ready FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = 'roles_system_role_key_unique'`
  )).rows as Array<{ valid: boolean; ready: boolean }>;

// Runs the migration against a thin wrapper that records every SQL string passed to raw()
// (knex's own `raw` is read-only, so it cannot be replaced on the instance).
async function recordRaw(): Promise<string[]> {
  const sqls: string[] = [];
  const spy = {
    raw: (sql: any, ...rest: any[]) => {
      sqls.push(String(sql));
      return (db.raw as any)(sql, ...rest);
    },
  };
  await migration.up(spy as unknown as Knex);
  return sqls;
}

describe('roles.system_role_key migration (real Postgres)', () => {
  const tenantA = uuidv4();
  const tenantB = uuidv4();
  const realA = uuidv4();
  const fakeA = uuidv4();
  const realB = uuidv4();

  beforeAll(async () => {
    try {
      admin = knexFactory(conn('postgres'));
      await admin.raw('SELECT 1');
      available = true;
    } catch {
      await admin?.destroy();
      admin = undefined;
      return;
    }
    await admin.raw(`CREATE DATABASE ${SCRATCH}`);
    db = knexFactory(conn(SCRATCH));
    await db.raw(`CREATE TABLE roles (
      tenant uuid NOT NULL, role_id uuid NOT NULL, role_name text NOT NULL,
      msp boolean NOT NULL DEFAULT true, client boolean NOT NULL DEFAULT false,
      created_at timestamptz DEFAULT now(), PRIMARY KEY (tenant, role_id))`);
    await db.raw(`CREATE TABLE role_permissions (
      tenant uuid NOT NULL, role_id uuid NOT NULL, permission_id uuid NOT NULL,
      PRIMARY KEY (tenant, role_id, permission_id))`);
    await db('roles').insert([
      { tenant: tenantA, role_id: fakeA, role_name: 'admin', created_at: '2026-01-01' },
      { tenant: tenantA, role_id: realA, role_name: 'Admin', created_at: '2026-02-01' },
      { tenant: tenantB, role_id: realB, role_name: 'Admin' },
    ]);
    await db('role_permissions').insert([
      { tenant: tenantA, role_id: realA, permission_id: uuidv4() },
      { tenant: tenantA, role_id: realA, permission_id: uuidv4() },
      { tenant: tenantA, role_id: fakeA, permission_id: uuidv4() },
    ]);
  });

  afterAll(async () => {
    await db?.destroy();
    if (admin) {
      await admin.raw(`DROP DATABASE IF EXISTS ${SCRATCH} WITH (FORCE)`);
      await admin.destroy();
    }
  });

  const keyed = async () =>
    (await db('roles').where({ system_role_key: 'msp_admin' }).select('tenant', 'role_id')) as Array<{ tenant: string; role_id: string }>;

  it('runs outside a transaction', () => {
    expect(migration.config.transaction).toBe(false);
  });

  // One ordered scenario: the suite shuffles test order, and these steps build on each other.
  it('up is valid and idempotent, and recovers from an invalid leftover index', async (ctx) => {
    if (!available) return ctx.skip();
    const indexOid = async () =>
      (await db.raw(`SELECT oid FROM pg_class WHERE relname = 'roles_system_role_key_unique'`)).rows;

    // 1. first up: valid unique index, one msp_admin per tenant (most grants wins in tenant A)
    await migration.up(db);
    expect(await indexState()).toEqual([{ valid: true, ready: true }]);
    const rows = await keyed();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.tenant === tenantA)?.role_id).toBe(realA);
    expect(rows.find((r) => r.tenant === tenantB)?.role_id).toBe(realB);

    // 2. second up is a no-op: same index object, same keys
    const before = await indexOid();
    const recorded = await recordRaw();
    expect(recorded.filter((q) => /CREATE\s+(UNIQUE\s+)?INDEX/i.test(q))).toEqual([]);
    expect(await indexOid()).toEqual(before);
    expect(await keyed()).toEqual(rows);
    expect(await indexState()).toEqual([{ valid: true, ready: true }]);

    // 3. an invalid leftover (failed CONCURRENTLY build) is replaced by a valid index
    await db.raw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'roles_system_role_key_unique'::regclass`);
    expect(await indexState()).toEqual([{ valid: false, ready: true }]);
    const rebuild = await recordRaw();
    expect(rebuild.some((q) => /CREATE\s+(UNIQUE\s+)?INDEX/i.test(q))).toBe(true);
    expect(await indexState()).toEqual([{ valid: true, ready: true }]);
    expect(await keyed()).toHaveLength(2);
  });

  // The following cases are self-contained (the suite shuffles test order).
  const IDX = 'roles_system_role_key_unique';
  const hasCreate = (qs: string[]) => qs.some((q) => /CREATE\s+(UNIQUE\s+)?INDEX/i.test(q));
  const hasDrop = (qs: string[]) => qs.some((q) => /DROP\s+INDEX\s+CONCURRENTLY/i.test(q));

  async function recordOn(conn: Knex): Promise<string[]> {
    const sqls: string[] = [];
    const spy = {
      raw: (sql: any, ...rest: any[]) => {
        sqls.push(String(sql));
        return (conn.raw as any)(sql, ...rest);
      },
    };
    await migration.up(spy as unknown as Knex);
    return sqls;
  }

  const indexShape = async (conn: Knex, schema = 'public') =>
    (await conn.raw(
      `SELECT i.indisvalid, i.indisready, i.indisunique, i.indnkeyatts, i.indnatts, i.indexrelid::oid::text AS oid,
         (SELECT array_agg(a.attname::text ORDER BY k.ord)
            FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
           WHERE k.ord <= i.indnkeyatts) AS keys
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relname = ? AND n.nspname = ?`,
      [IDX, schema]
    )).rows as Array<any>;

  const expectProperIndex = (rows: any[]) => {
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      indisvalid: true, indisready: true, indisunique: true, indnkeyatts: 2, indnatts: 2,
      keys: ['tenant', 'system_role_key'],
    });
  };

  it('skips CREATE INDEX when search_path is information_schema, public', async (ctx) => {
    if (!available) return ctx.skip();
    await db.raw(`DROP INDEX IF EXISTS ${IDX}`);
    await migration.up(db);
    const before = await indexShape(db);
    expectProperIndex(before);

    const odd = knexFactory({
      ...conn(SCRATCH),
      pool: { min: 0, max: 1, afterCreate: (c: any, done: any) => c.query('SET search_path = information_schema, public', (e: any) => done(e, c)) },
    });
    try {
      expect((await odd.raw('SHOW search_path')).rows[0].search_path).toBe('information_schema, public');
      const recorded = await recordOn(odd);
      expect(hasCreate(recorded)).toBe(false);
      expect(hasDrop(recorded)).toBe(false);
    } finally {
      await odd.destroy();
    }
    expect((await indexShape(db))[0].oid).toBe(before[0].oid);
  });

  it('replaces a lookalike UNIQUE (role_id) INCLUDE (tenant, system_role_key) index', async (ctx) => {
    if (!available) return ctx.skip();
    await migration.up(db);
    await db.raw(`DROP INDEX IF EXISTS ${IDX}`);
    await db.raw(
      `CREATE UNIQUE INDEX ${IDX} ON roles (role_id) INCLUDE (tenant, system_role_key) WHERE system_role_key IS NOT NULL`
    );
    const lookalike = await indexShape(db);
    expect(lookalike[0]).toMatchObject({ indnkeyatts: 1, indnatts: 3 });

    const recorded = await recordRaw();
    expect(hasDrop(recorded)).toBe(true);
    expect(hasCreate(recorded)).toBe(true);
    const after = await indexShape(db);
    expectProperIndex(after);
    expect(after[0].oid).not.toBe(lookalike[0].oid);
  });

  it.each(['tenant data', 'tenant.data'])('rebuilds a mismatched index in quoted schema %j resolved via search_path', async (schemaName, ctx) => {
    if (!available) return ctx.skip();
    const qs = `"${schemaName}"`;
    await db.raw(`CREATE SCHEMA ${qs}`);
    try {
      await db.raw(`CREATE TABLE ${qs}.roles (
        tenant uuid NOT NULL, role_id uuid NOT NULL, role_name text NOT NULL,
        msp boolean NOT NULL DEFAULT true, client boolean NOT NULL DEFAULT false,
        created_at timestamptz DEFAULT now(), PRIMARY KEY (tenant, role_id))`);
      await db.raw(`CREATE TABLE ${qs}.role_permissions (
        tenant uuid NOT NULL, role_id uuid NOT NULL, permission_id uuid NOT NULL,
        PRIMARY KEY (tenant, role_id, permission_id))`);
      await db.raw(`ALTER TABLE ${qs}.roles ADD COLUMN system_role_key text`);
      await db.raw(
        `CREATE UNIQUE INDEX ${IDX} ON ${qs}.roles (role_id) INCLUDE (tenant, system_role_key) WHERE system_role_key IS NOT NULL`
      );
      const publicBefore = await indexShape(db);
      const scoped = knexFactory({
        ...conn(SCRATCH),
        pool: { min: 0, max: 1, afterCreate: (c: any, done: any) => c.query(`SET search_path = ${qs}`, (e: any) => done(e, c)) },
      });
      try {
        const recorded = await recordOn(scoped);
        expect(hasDrop(recorded)).toBe(true);
        expect(hasCreate(recorded)).toBe(true);
        expect(recorded.some((q) => q.includes(`${qs}."${IDX}"`))).toBe(true);
      } finally {
        await scoped.destroy();
      }
      expectProperIndex(await indexShape(db, schemaName));
      // the other schema's index is untouched
      expect(await indexShape(db)).toEqual(publicBefore);
    } finally {
      await db.raw(`DROP SCHEMA ${qs} CASCADE`);
    }
  });

  describe('same-name relation that is not an index on roles', () => {
    // Drops whatever currently holds the index name, whatever its kind, plus the scratch table.
    const clearName = async () => {
      await db.raw('DROP TABLE IF EXISTS other_t');
      const kind = (await db.raw(`SELECT relkind FROM pg_class WHERE relname = '${IDX}' AND relnamespace = 'public'::regnamespace`)).rows[0]?.relkind;
      if (kind === 'i') await db.raw(`DROP INDEX ${IDX}`);
      else if (kind === 'r') await db.raw(`DROP TABLE ${IDX}`);
      else if (kind === 'S') await db.raw(`DROP SEQUENCE ${IDX}`);
    };
    const conflictCases: Array<[string, string, string]> = [
      ['an index on a different table', 'CREATE TABLE other_t (a int); CREATE UNIQUE INDEX roles_system_role_key_unique ON other_t (a)', 'index on table "public"."other_t"'],
      ['a table', 'CREATE TABLE roles_system_role_key_unique (a int)', 'table'],
      ['a sequence', 'CREATE SEQUENCE roles_system_role_key_unique', 'sequence'],
    ];
    it.each(conflictCases)('rejects %s without dropping it', async (_label, setup, expected, ctx) => {
      if (!available) return ctx.skip();
      await clearName();
      await migration.up(db);
      await clearName();
      try {
        await db.raw(setup);
        const objBefore = (await db.raw(`SELECT oid::text, relkind FROM pg_class WHERE relname = '${IDX}'`)).rows;
        expect(objBefore).toHaveLength(1);
        await expect(migration.up(db)).rejects.toThrow(`"public"."${IDX}"`);
        await expect(migration.up(db)).rejects.toThrow(expected);
        // nothing was dropped and no index was added to roles
        expect((await db.raw(`SELECT oid::text, relkind FROM pg_class WHERE relname = '${IDX}'`)).rows).toEqual(objBefore);
        expect(
          (await db.raw(`SELECT 1 FROM pg_index WHERE indrelid = 'roles'::regclass AND indexrelid = ?::regclass`, [`public.${IDX}`])).rows
        ).toHaveLength(0);
      } finally {
        await clearName();
      }
      // recovers once the conflict is gone
      await migration.up(db);
      expectProperIndex(await indexShape(db));
    });
  });
});
