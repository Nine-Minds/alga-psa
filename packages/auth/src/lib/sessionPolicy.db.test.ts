// DB-backed (throwaway database): F008 / T003. Real policy store + real break-glass lookup.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import knexFactory, { type Knex } from 'knex';
import { randomUUID } from 'crypto';

const holder: { knex?: Knex } = {};
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => holder.knex }));
vi.mock('@alga-psa/core/logger', () => ({ default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { isSessionRevokedByLoginPolicy } from './passwordLoginGate';
import { invalidateTenantAuthPolicyCache, loadTenantAuthPolicy } from './authPolicyStore';

const pw = fs.readFileSync(path.join(os.homedir(), 'alga-psa/secrets/postgres_password'), 'utf8').trim();
const cfg = (database: string) => ({ client: 'pg', connection: { host: '127.0.0.1', port: 5432, user: 'postgres', password: pw, database } });
const dbName = `sp_test_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
const tenant = randomUUID();
const [bg, plain] = [randomUUID(), randomUUID()];
const adminRole = randomUUID();

const claims = (userId: string, over: any = {}) => ({
  tenant, userId, userType: 'internal', loginMethod: 'credentials', authIssuedAtMs: Date.now(), ...over,
});
const setPolicy = async (sso: any) => {
  await holder.knex!('tenant_settings').where({ tenant }).update({ settings: JSON.stringify({ sso }) });
};
const ON = { requireSsoForInternalUsers: true, passwordAuthDisabledAt: new Date(Date.now() - 1000).toISOString(), passwordBreakGlassUserIds: [bg] };

beforeAll(async () => {
  const admin = knexFactory(cfg('postgres'));
  await admin.raw(`CREATE DATABASE ${dbName}`);
  await admin.destroy();
  const k = (holder.knex = knexFactory(cfg(dbName)));
  await k.raw(`
    CREATE TABLE tenant_settings (tenant uuid primary key, settings jsonb);
    CREATE TABLE users (tenant uuid, user_id uuid, user_type text, is_inactive boolean, two_factor_enabled boolean);
    CREATE TABLE roles (tenant uuid, role_id uuid, role_name text);
    CREATE TABLE user_roles (tenant uuid, user_id uuid, role_id uuid);`);
  await k('tenant_settings').insert({ tenant, settings: JSON.stringify({}) });
  await k('users').insert([
    { tenant, user_id: bg, user_type: 'internal', is_inactive: false, two_factor_enabled: true },
    { tenant, user_id: plain, user_type: 'internal', is_inactive: false, two_factor_enabled: true },
  ]);
  await k('roles').insert({ tenant, role_id: adminRole, role_name: 'Admin' });
  await k('user_roles').insert({ tenant, user_id: bg, role_id: adminRole });
});
afterAll(async () => {
  await holder.knex?.destroy();
  const admin = knexFactory(cfg('postgres'));
  await admin.raw(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.destroy();
});

describe('Require-SSO session validation (live)', () => {
  it('a password sign-in racing the policy change is rejected on first use after the cache refreshes', async () => {
    // Replica with a stale cached "SSO off" policy mints a credentials session after the cutoff.
    invalidateTenantAuthPolicyCache(tenant);
    await loadTenantAuthPolicy(tenant); // caches "off"
    await setPolicy(ON); // admin enables Require SSO on another replica
    const session = claims(plain);
    expect(await isSessionRevokedByLoginPolicy(session)).toBe(false); // stale cache, within TTL
    invalidateTenantAuthPolicyCache(tenant); // TTL elapsed
    expect(await isSessionRevokedByLoginPolicy(session)).toBe(true);
  });

  it('keeps an eligible break-glass credentials session; drops it when the user becomes ineligible or is delisted', async () => {
    await setPolicy(ON);
    invalidateTenantAuthPolicyCache(tenant);
    expect(await isSessionRevokedByLoginPolicy(claims(bg))).toBe(false);
    expect(await isSessionRevokedByLoginPolicy(claims(bg, { loginMethod: 'google' }))).toBe(false);

    await holder.knex!('users').where({ user_id: bg }).update({ two_factor_enabled: false });
    expect(await isSessionRevokedByLoginPolicy(claims(bg))).toBe(true);
    await holder.knex!('users').where({ user_id: bg }).update({ two_factor_enabled: true, is_inactive: true });
    expect(await isSessionRevokedByLoginPolicy(claims(bg))).toBe(true);
    await holder.knex!('users').where({ user_id: bg }).update({ is_inactive: false });
    await holder.knex!('user_roles').where({ user_id: bg }).del();
    expect(await isSessionRevokedByLoginPolicy(claims(bg))).toBe(true);
    await holder.knex!('user_roles').insert({ tenant, user_id: bg, role_id: adminRole });
    expect(await isSessionRevokedByLoginPolicy(claims(bg))).toBe(false);
    await setPolicy({ ...ON, passwordBreakGlassUserIds: [] });
    invalidateTenantAuthPolicyCache(tenant);
    expect(await isSessionRevokedByLoginPolicy(claims(bg))).toBe(true);
  });

  it('does nothing once SSO is not required', async () => {
    await setPolicy({});
    invalidateTenantAuthPolicyCache(tenant);
    expect(await isSessionRevokedByLoginPolicy(claims(plain))).toBe(false);
  });
});
