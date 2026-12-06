// DB-backed (throwaway database on the test Postgres, configured via DB_HOST/DB_PORT/DB_USER_ADMIN/DB_PASSWORD_ADMIN): F007 / T001.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'url';
import knexFactory, { type Knex } from 'knex';
import { randomUUID } from 'crypto';

const holder: { knex?: Knex; cookieSet: any[] } = { cookieSet: [] };

vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => holder.knex }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ set: (...args: any[]) => holder.cookieSet.push(args) }),
}));
vi.mock('@alga-psa/core/logger', () => ({ default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('./authenticator/authenticator', () => ({ verifyAuthenticator: (code: string) => code === '123456' }));

const policyState = { allowSkip: true };
vi.mock('./authPolicyStore', () => ({
  loadTenantAuthPolicy: async () => ({
    requireSsoForInternalUsers: false,
    require2faForInternalUsers: false,
    require2faForClientUsers: false,
    allowKnownDevice2faSkip: policyState.allowSkip,
    passwordBreakGlassUserIds: [],
    passwordAuthDisabledAt: null,
  }),
  listBreakGlassCandidates: async () => [],
  recordLoginRefusal: async () => undefined,
}));

import {
  REMEMBER_DEVICE_COOKIE,
  hashRememberDeviceToken,
  issueRememberDeviceToken,
  revokeRememberDeviceTokensForUser,
  verifyRememberDeviceToken,
} from './rememberDevice';
import { completePasswordLoginSecondFactor, TwoFactorRequiredError } from './passwordLoginGate';

const adminUrl = () => (database: string) => ({ client: 'pg', connection: {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER_ADMIN || 'postgres',
  password: process.env.DB_PASSWORD_ADMIN,
  database,
} });

const dbName = `rd_test_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
const tenant = randomUUID();
const otherTenant = randomUUID();
const userId = randomUUID();
const otherUser = randomUUID();

const user = (over: any = {}) =>
  ({ user_id: userId, tenant, user_type: 'internal', two_factor_enabled: true, two_factor_secret: 'S',
     two_factor_required_new_device: true, is_inactive: false, ...over }) as any;
const req = (cookie?: string, ua = 'Victim-UA') =>
  ({ headers: { get: (k: string) => (k === 'cookie' ? cookie : k === 'user-agent' ? ua : null) } });

beforeAll(async () => {
  const cfg = adminUrl();
  const admin = knexFactory(cfg('postgres'));
  await admin.raw(`CREATE DATABASE ${dbName}`);
  await admin.destroy();
  holder.knex = knexFactory(cfg(dbName));
  const migration = await import(fileURLToPath(new URL('../../../../server/migrations/20261206130000_create_remember_device_tokens.cjs', import.meta.url)));
  await (migration.default ?? migration).up(holder.knex);
});

afterAll(async () => {
  await holder.knex?.destroy();
  const admin = knexFactory(adminUrl()('postgres'));
  await admin.raw(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.destroy();
});

beforeEach(() => {
  holder.cookieSet = [];
  policyState.allowSkip = true;
});

describe('remember-device token store', () => {
  it('stores only the hash, binds to tenant+user, expires and revokes', async () => {
    const knex = holder.knex!;
    const { token } = await issueRememberDeviceToken(knex, { tenant, userId });
    const row = await knex('remember_device_tokens').where({ tenant, user_id: userId }).first();
    expect(row.token_hash).toBe(hashRememberDeviceToken(token));
    expect(JSON.stringify(row)).not.toContain(token);

    expect(await verifyRememberDeviceToken(knex, { tenant, userId, token })).toBe(true);
    expect(await verifyRememberDeviceToken(knex, { tenant, userId: otherUser, token })).toBe(false);
    expect(await verifyRememberDeviceToken(knex, { tenant: otherTenant, userId, token })).toBe(false);
    expect(await verifyRememberDeviceToken(knex, { tenant, userId, token: 'nope' })).toBe(false);
    expect(
      await verifyRememberDeviceToken(knex, { tenant, userId, token, now: new Date(Date.now() + 31 * 86400_000) }),
    ).toBe(false);

    expect(await revokeRememberDeviceTokensForUser(knex, { tenant, userId })).toBeGreaterThan(0);
    expect(await verifyRememberDeviceToken(knex, { tenant, userId, token })).toBe(false);
  });
});

describe('completePasswordLoginSecondFactor remember-device skip', () => {
  it('replaying the victim User-Agent (no cookie) is still challenged, identically to any other attempt', async () => {
    const knex = holder.knex!;
    await knex('remember_device_tokens').insert({
      tenant, user_id: userId, token_hash: 'x'.repeat(8), user_agent: 'Victim-UA',
      expires_at: new Date(Date.now() + 1e9),
    });
    for (const r of [req(undefined, 'Victim-UA'), req(undefined, 'Other-UA'), req(`${REMEMBER_DEVICE_COOKIE}=bogus`, 'Victim-UA')]) {
      await expect(
        completePasswordLoginSecondFactor({ user: user(), twoFactorCode: undefined, request: r, onInvalidCode: async () => {} }),
      ).rejects.toBeInstanceOf(TwoFactorRequiredError);
    }
  });

  it('mints a cookie token only after a successful TOTP, then the cookie skips TOTP', async () => {
    const onInvalid = vi.fn(async () => {});
    await expect(
      completePasswordLoginSecondFactor({ user: user(), twoFactorCode: '000000', request: req(), onInvalidCode: onInvalid }),
    ).rejects.toBeTruthy();
    expect(onInvalid).toHaveBeenCalled();
    expect(holder.cookieSet).toHaveLength(0);

    await completePasswordLoginSecondFactor({ user: user(), twoFactorCode: '123456', request: req(), onInvalidCode: async () => {} });
    expect(holder.cookieSet).toHaveLength(1);
    const [name, token, opts] = holder.cookieSet[0];
    expect(name).toBe(REMEMBER_DEVICE_COOKIE);
    expect(opts).toMatchObject({ httpOnly: true, sameSite: 'lax' });

    await expect(
      completePasswordLoginSecondFactor({ user: user(), twoFactorCode: undefined, request: req(`${REMEMBER_DEVICE_COOKIE}=${token}`), onInvalidCode: async () => {} }),
    ).resolves.toBeUndefined();
    // another user presenting the same cookie is still challenged
    await expect(
      completePasswordLoginSecondFactor({ user: user({ user_id: otherUser }), twoFactorCode: undefined, request: req(`${REMEMBER_DEVICE_COOKIE}=${token}`), onInvalidCode: async () => {} }),
    ).rejects.toBeInstanceOf(TwoFactorRequiredError);
  });
});
