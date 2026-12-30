import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { ensureTestAppRole, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { getSecret } from '../../lib/utils/getSecret';

wireLocalTestDbEnv();
const describeDb = await describeWithDb();

// The first migration GRANTs to the app role. A suite that migrates its own
// database must create the role itself, or it fails whenever it runs first.
describeDb('ensureTestAppRole', () => {
  // A throwaway name: the real role may own objects in other suites' databases.
  const role = `app_role_test_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  let admin: Knex;

  beforeAll(async () => {
    vi.stubEnv('DB_USER_SERVER', role);
    admin = knex({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST || '127.0.0.1',
        port: Number(process.env.DB_PORT || 5432),
        user: process.env.DB_USER_ADMIN || 'postgres',
        password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'),
        database: 'postgres',
      },
      pool: { min: 0, max: 1 },
    });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await admin.raw('DROP ROLE IF EXISTS ??', [role]);
    await admin.destroy();
  });

  it('creates a missing login role that can be granted to, and is safe to repeat', async () => {
    const find = () => admin('pg_roles').where({ rolname: role }).select('rolcanlogin');
    expect(await find()).toEqual([]);

    await ensureTestAppRole(admin);
    expect(await find()).toEqual([{ rolcanlogin: true }]);
    await admin.raw('GRANT USAGE ON SCHEMA public TO ??', [role]);
    await admin.raw('REVOKE USAGE ON SCHEMA public FROM ??', [role]);

    await ensureTestAppRole(admin);
    expect(await find()).toEqual([{ rolcanlogin: true }]);
  });
});
