// DB-backed (throwaway database on the dev Postgres): redeeming a reset token revokes the user's
// remembered devices in the same transaction as the password write, so an old device token no
// longer skips TOTP after a reset, and the revocation rolls back with the password if it fails.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'url';
import knexFactory, { type Knex } from 'knex';
import { randomUUID } from 'crypto';

const holder: { knex?: Knex } = {};
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => holder.knex }));
vi.mock('next/headers', () => ({ cookies: async () => ({ set: () => {} }) }));
vi.mock('@alga-psa/core/logger', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), system: vi.fn() },
}));
vi.mock('@alga-psa/core/encryption', () => ({ hashPassword: async (p: string) => `hashed:${p}` }));
vi.mock('../passwordLoginGate', () => ({ isPasswordResetPermitted: async () => true }));

const resolved: { subject?: any; user?: any } = {};
vi.mock('../../services/PasswordResetService', () => ({
  PasswordResetService: {
    isServiceToken: () => true,
    resolveToken: async () => resolved,
    // Same contract as the real service: the callback runs inside the claiming transaction.
    redeemToken: async (_token: string, write: (trx: Knex.Transaction, r: unknown) => Promise<boolean>) =>
      holder.knex!.transaction(async (trx) => write(trx, resolved)),
  },
}));

import { issueRememberDeviceToken, verifyRememberDeviceToken } from '../rememberDevice';
import { redeemResetToken } from './redeemResetToken';

const cfg = (database: string) => ({ client: 'pg', connection: {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER_ADMIN || 'postgres',
  password: process.env.DB_PASSWORD_ADMIN,
  database,
} });
const dbName = `rd_reset_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
const tenant = randomUUID();

beforeAll(async () => {
  const admin = knexFactory(cfg('postgres'));
  await admin.raw(`CREATE DATABASE ${dbName}`);
  await admin.destroy();
  holder.knex = knexFactory(cfg(dbName));
  await holder.knex.schema.createTable('users', (t) => {
    t.uuid('user_id').notNullable(); t.uuid('tenant').notNullable(); t.text('hashed_password');
    t.timestamp('updated_at');
    t.primary(['tenant', 'user_id']);
  });
  const migration = await import(fileURLToPath(new URL('../../../../../server/migrations/20261231150000_create_remember_device_tokens.cjs', import.meta.url)));
  await (migration.default ?? migration).up(holder.knex);
});

afterAll(async () => {
  await holder.knex?.destroy();
  const admin = knexFactory(cfg('postgres'));
  await admin.raw(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.destroy();
});

describe('password reset revokes remembered devices', () => {
  it('sets revoked_at on the active token in the reset transaction, and the token is no longer honoured', async () => {
    const userId = randomUUID();
    const otherUserId = randomUUID();
    await holder.knex!('users').insert([
      { user_id: userId, tenant, hashed_password: 'old' },
      { user_id: otherUserId, tenant, hashed_password: 'old' },
    ]);
    const { token } = await issueRememberDeviceToken(holder.knex!, { tenant, userId });
    const other = await issueRememberDeviceToken(holder.knex!, { tenant, userId: otherUserId });
    expect(await verifyRememberDeviceToken(holder.knex!, { tenant, userId, token })).toBe(true);
    expect(await holder.knex!('remember_device_tokens').where({ tenant, user_id: userId }).whereNull('revoked_at')).toHaveLength(1);

    resolved.subject = { tenant, user_id: userId, user_type: 'internal' };
    resolved.user = { user_id: userId, tenant, user_type: 'internal' };
    expect(await redeemResetToken('reset-token', 'a-new-password')).toBe(true);

    expect((await holder.knex!('users').where({ tenant, user_id: userId }).first()).hashed_password).toBe('hashed:a-new-password');
    const rows = await holder.knex!('remember_device_tokens').where({ tenant, user_id: userId });
    expect(rows).toHaveLength(1);
    expect(rows[0].revoked_at).not.toBeNull();
    expect(await verifyRememberDeviceToken(holder.knex!, { tenant, userId, token })).toBe(false);
    // Another user's remembered device is untouched.
    expect(await verifyRememberDeviceToken(holder.knex!, { tenant, userId: otherUserId, token: other.token })).toBe(true);
  });
});
