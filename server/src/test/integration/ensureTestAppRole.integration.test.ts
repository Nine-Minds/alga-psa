import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureTestAppRole, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * Suites that build their own database and run migrations directly must not depend on an earlier suite having
 * created the app role: the first migration GRANTs to it, so on a fresh CI Postgres a suite that happens to run
 * first in its shard failed with `role "app_user" does not exist` (marketplaceInvoiceProtection, shard 2).
 */
wireLocalTestDbEnv();

describe('ensureTestAppRole', () => {
  const role = `alga_test_role_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const previousUser = process.env.DB_USER_SERVER;
  let admin: Knex;

  const roleExists = async () =>
    (await admin.raw('SELECT 1 FROM pg_roles WHERE rolname = ?', [role])).rows.length > 0;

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
      pool: { min: 0, max: 1 },
    });
  });

  afterAll(async () => {
    if (previousUser === undefined) delete process.env.DB_USER_SERVER;
    else process.env.DB_USER_SERVER = previousUser;
    await admin.raw(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
    await admin.destroy();
  });

  it('creates the configured app role when it does not exist, and is idempotent', async () => {
    process.env.DB_USER_SERVER = role;
    expect(await roleExists()).toBe(false);

    await ensureTestAppRole(admin);
    expect(await roleExists()).toBe(true);
    const { rows } = await admin.raw('SELECT rolcanlogin FROM pg_roles WHERE rolname = ?', [role]);
    expect(rows[0].rolcanlogin).toBe(true);

    await expect(ensureTestAppRole(admin)).resolves.toBeUndefined();
    expect(await roleExists()).toBe(true);
  });
});
