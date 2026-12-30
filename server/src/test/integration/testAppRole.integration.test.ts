import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ensureTestAppRole, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { getSecret } from '../../lib/utils/getSecret';

wireLocalTestDbEnv();
const describeDb = await describeWithDb();

// The first migration grants to the app role. A suite that migrates its own
// database may be the first in its shard, on a server that has no such role yet.
describeDb('ensureTestAppRole', () => {
  const role = `app_role_test_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  let admin: Knex;
  const passwordHash = async () =>
    (await admin.raw('SELECT rolpassword FROM pg_authid WHERE rolname = ?', [role])).rows[0]?.rolpassword;

  beforeAll(async () => {
    admin = knex({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST || '127.0.0.1',
        port: Number(process.env.DB_PORT || 5432),
        user: process.env.DB_USER_ADMIN || 'postgres',
        password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'),
        database: 'postgres',
      },
      pool: { min: 1, max: 1 },
    });
  });

  afterAll(async () => {
    await admin?.raw('DROP ROLE IF EXISTS ??', [role]);
    await admin?.destroy();
  });

  it('creates a missing role that can be granted to, and leaves an existing one alone', async () => {
    const grant = () => admin.transaction(async (trx) => {
      await trx.raw('GRANT USAGE ON SCHEMA public TO ??', [role]);
      await trx.raw('REVOKE USAGE ON SCHEMA public FROM ??', [role]);
    });
    await expect(grant()).rejects.toMatchObject({ code: '42704' });

    await ensureTestAppRole(admin, role);
    await expect(grant()).resolves.toBeUndefined();

    await admin.raw(`ALTER ROLE ?? PASSWORD 'someone-elses'`, [role]);
    const before = await passwordHash();
    await ensureTestAppRole(admin, role);
    expect(before).toBeTruthy();
    expect(await passwordHash()).toBe(before);
  });
});
