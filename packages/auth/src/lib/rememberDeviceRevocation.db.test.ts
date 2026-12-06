// DB-backed (throwaway database on the dev Postgres): remember-device tokens are revoked on
// password change/reset and 2FA enable/disable/re-enroll, so an old token no longer skips TOTP.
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
vi.mock('./authenticator/authenticator', () => ({ verifyAuthenticator: () => true }));
vi.mock('./authPolicyStore', () => ({
  loadTenantAuthPolicy: async () => ({
    requireSsoForInternalUsers: false, require2faForInternalUsers: false, require2faForClientUsers: false,
    allowKnownDevice2faSkip: true, passwordBreakGlassUserIds: [], passwordAuthDisabledAt: null,
  }),
  listBreakGlassCandidates: async () => [],
  recordLoginRefusal: async () => undefined,
}));

import { issueRememberDeviceToken, REMEMBER_DEVICE_COOKIE } from './rememberDevice';
import { completePasswordLoginSecondFactor, TwoFactorRequiredError } from './passwordLoginGate';
import { revokeRememberDeviceTokens } from '@alga-psa/db';
import User from '@alga-psa/db/models/user';

const cfg = (database: string) => ({ client: 'pg', connection: {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER_ADMIN || 'postgres',
  password: process.env.DB_PASSWORD_ADMIN,
  database,
} });
const dbName = `rd_rev_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
const tenant = randomUUID();

const req = (cookie?: string) => ({ headers: { get: (k: string) => (k === 'cookie' ? cookie : null) } });
const skipsTotp = async (userId: string, token: string) => {
  try {
    await completePasswordLoginSecondFactor({
      user: { user_id: userId, tenant, user_type: 'internal', two_factor_enabled: true, two_factor_secret: 'S',
        two_factor_required_new_device: true, is_inactive: false } as any,
      twoFactorCode: undefined,
      request: req(`${REMEMBER_DEVICE_COOKIE}=${token}`) as any,
      onInvalidCode: async () => {},
    });
    return true;
  } catch (e) {
    if (e instanceof TwoFactorRequiredError) return false;
    throw e;
  }
};

async function newUserWithToken() {
  const userId = randomUUID();
  await holder.knex!('users').insert({ user_id: userId, tenant, hashed_password: 'old' });
  const { token } = await issueRememberDeviceToken(holder.knex!, { tenant, userId });
  expect(await skipsTotp(userId, token)).toBe(true); // sanity: token works before the event
  return { userId, token };
}

beforeAll(async () => {
  const admin = knexFactory(cfg('postgres'));
  await admin.raw(`CREATE DATABASE ${dbName}`);
  await admin.destroy();
  holder.knex = knexFactory(cfg(dbName));
  await holder.knex.schema.createTable('users', (t) => {
    t.uuid('user_id').notNullable(); t.uuid('tenant').notNullable(); t.text('hashed_password');
    t.primary(['tenant', 'user_id']);
  });
  const migration = await import(fileURLToPath(new URL('../../../../server/migrations/20261206130000_create_remember_device_tokens.cjs', import.meta.url)));
  await (migration.default ?? migration).up(holder.knex);
});

afterAll(async () => {
  await holder.knex?.destroy();
  const admin = knexFactory(cfg('postgres'));
  await admin.raw(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.destroy();
});

describe('remember-device revocation on credential events', () => {
  it('User.updatePassword revokes (password change / admin reset)', async () => {
    const { userId, token } = await newUserWithToken();
    await User.updatePassword(userId, tenant, 'new-hash');
    expect(await skipsTotp(userId, token)).toBe(false);
  });

  it('User.updatePasswordIfCurrent revokes', async () => {
    const { userId, token } = await newUserWithToken();
    expect(await User.updatePasswordIfCurrent(userId, tenant, 'old', 'new-hash')).toBe(true);
    expect(await skipsTotp(userId, token)).toBe(false);
  });

  it('User.updatePasswordIfUnchanged revokes, and a no-op update does not', async () => {
    const a = await newUserWithToken();
    expect(await User.updatePasswordIfUnchanged(a.userId, tenant, 'wrong', 'x')).toBe(false);
    expect(await skipsTotp(a.userId, a.token)).toBe(true);
    expect(await User.updatePasswordIfUnchanged(a.userId, tenant, 'old', 'x')).toBe(true);
    expect(await skipsTotp(a.userId, a.token)).toBe(false);
  });

  it('revokeRememberDeviceTokens (used by 2FA enable/disable/re-enroll, reset and onboarding password) revokes only that user', async () => {
    const a = await newUserWithToken();
    const b = await newUserWithToken();
    await revokeRememberDeviceTokens(holder.knex!, { tenant, userId: a.userId });
    expect(await skipsTotp(a.userId, a.token)).toBe(false);
    expect(await skipsTotp(b.userId, b.token)).toBe(true);
  });
});
