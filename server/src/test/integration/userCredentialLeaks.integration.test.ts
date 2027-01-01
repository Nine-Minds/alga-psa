/**
 * Security card f891204a — F006/F010-F012/F014-F016, tests T005/T006/T020.
 *
 * Behavioral: the real user actions run against a real Postgres with canary
 * credential values seeded into users.hashed_password / users.two_factor_secret,
 * and each result is scanned recursively for sensitive keys and canary values.
 *
 * Run: TEST_DB_PORT=5432 TEST_DB_NAME=test_db_userleaks npx vitest run \
 *   --config vitest.config.ts src/test/integration/userCredentialLeaks.integration.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

import { tenantDb } from '@alga-psa/db';
import { SENSITIVE_USER_FIELDS } from '@alga-psa/types';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
  publishWorkflowEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const HOOK_TIMEOUT = 180_000;
const auth = vi.hoisted(() => ({ tenant: '', actor: null as any }));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    hasPermission: vi.fn().mockResolvedValue(true),
    getCurrentUser: vi.fn(async () => auth.actor),
    withAuth: (action: any) => async (...args: unknown[]) => {
      const { runWithTenant } = await import('@alga-psa/db');
      return runWithTenant(auth.tenant, () => action(auth.actor, { tenant: auth.tenant }, ...args));
    },
    withOptionalAuth: (action: any) => async (...args: unknown[]) => {
      const { runWithTenant } = await import('@alga-psa/db');
      return runWithTenant(auth.tenant, () => action(auth.actor, { tenant: auth.tenant }, ...args));
    },
  };
});
vi.mock('../../../../packages/user-composition/src/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  hasPermission: vi.fn().mockResolvedValue(true),
}));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: async () => ({ knex: db, tenant: auth.tenant }),
    withTransaction: async (knex: Knex, cb: (trx: Knex.Transaction) => Promise<unknown>) => knex.transaction(cb),
  };
});

let db: Knex;
const cleanupTenants = new Set<string>();
const HASH_CANARY = 'CANARY-HASH-$2b$12$' + randomUUID();
const TOTP_CANARY = 'CANARY-TOTP-' + randomUUID();
const CANARIES = [HASH_CANARY, TOTP_CANARY];

function table(tenant: string, name: string) {
  return tenantDb(db, tenant).table(name);
}
function unscoped(name: string) {
  return tenantDb(db, '__user_leak_fixture__').unscoped(name, 'credential leak integration fixture');
}

/** Recursively assert no sensitive key and no canary value appears anywhere in `value`. */
function expectNoCredentialMaterial(value: unknown, label: string) {
  const seen = new Set<unknown>();
  const walk = (node: unknown, path: string) => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      for (const canary of CANARIES) expect(node.includes(canary), `${label}: canary at ${path}`).toBe(false);
      return;
    }
    if (typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) return node.forEach((v, i) => walk(v, `${path}[${i}]`));
    for (const [key, v] of Object.entries(node as Record<string, unknown>)) {
      expect((SENSITIVE_USER_FIELDS as readonly string[]).includes(key), `${label}: sensitive key ${path}.${key}`).toBe(false);
      walk(v, `${path}.${key}`);
    }
  };
  walk(value, '$');
  expect(JSON.stringify(value) ?? '').not.toMatch(/hashed_password|two_factor_secret|CANARY-/);
}

type Fixture = { tenantId: string; adminId: string; managerId: string; reportId: string; clientUserId: string; clientId: string };

async function seed(): Promise<Fixture> {
  const tenantId = randomUUID();
  cleanupTenants.add(tenantId);
  const tcols = await unscoped('tenants').columnInfo();
  await unscoped('tenants').insert({
    tenant: tenantId,
    ...('company_name' in tcols ? { company_name: 'Leak PSA' } : { client_name: 'Leak PSA' }),
    email: `${tenantId}@example.com`,
  });
  const clientId = randomUUID();
  await table(tenantId, 'clients').insert({ tenant: tenantId, client_id: clientId, client_name: 'Acme' });
  const contactId = randomUUID();
  await table(tenantId, 'contacts').insert({
    tenant: tenantId, contact_name_id: contactId, client_id: clientId, full_name: 'Portal Person', email: `p-${contactId.slice(0, 6)}@acme.example`,
  });
  const mk = async (name: string, extra: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await table(tenantId, 'users').insert({
      tenant: tenantId, user_id: id, username: `${name}-${id.slice(0, 6)}`, email: `${name}-${id.slice(0, 6)}@example.com`,
      first_name: name, last_name: 'Canary', user_type: 'internal', is_inactive: false,
      hashed_password: HASH_CANARY, two_factor_secret: TOTP_CANARY, two_factor_enabled: true, ...extra,
    });
    return id;
  };
  const adminId = await mk('admin');
  const managerId = await mk('manager');
  const reportId = await mk('report', { reports_to: managerId });
  const clientUserId = await mk('portal', { user_type: 'client', contact_id: contactId });
  return { tenantId, adminId, managerId, reportId, clientUserId, clientId };
}

async function actAs(tenantId: string, userId: string) {
  const row = await table(tenantId, 'users').where({ user_id: userId }).first();
  // The session user carries the full credential row (worst case for the boundary).
  auth.tenant = tenantId;
  auth.actor = { ...row, roles: [] };
}

describe('user credential material never crosses an action boundary', () => {
  let f: Fixture;
  let q: typeof import('@alga-psa/user-composition/actions');
  let clientActions: typeof import('@alga-psa/client-portal/actions');
  let portalActions: typeof import('@alga-psa/portal-shared/actions/portalInvitationActions');

  beforeAll(async () => {
    wireLocalTestDbEnv();
    process.env.TEST_DB_PORT = process.env.TEST_DB_PORT || '5432';
    process.env.DB_PORT = process.env.TEST_DB_PORT;
    process.env.APP_ENV = process.env.APP_ENV || 'test';
    db = await createTestDbConnection({ runSeeds: false });
    q = await import('@alga-psa/user-composition/actions');
    clientActions = await import('@alga-psa/client-portal/actions');
    portalActions = await import('@alga-psa/portal-shared/actions/portalInvitationActions');
    f = await seed();
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    for (const t of cleanupTenants) {
      for (const name of ['user_roles', 'users', 'contacts', 'clients']) await table(t, name).del().catch(() => undefined);
      await unscoped('tenants').where({ tenant: t }).del().catch(() => undefined);
    }
    await db?.destroy().catch(() => undefined);
  }, HOOK_TIMEOUT);

  it('seeded the canary credentials', async () => {
    const row = await table(f.tenantId, 'users').where({ user_id: f.adminId }).first();
    expect(row.hashed_password).toBe(HASH_CANARY);
    expect(row.two_factor_secret).toBe(TOTP_CANARY);
  });

  it('getAllUsers (Settings > Teams) is credential-free and keeps safe fields (T006)', async () => {
    await actAs(f.tenantId, f.adminId);
    const users = await q.getAllUsers(true);
    expect(users.length).toBeGreaterThanOrEqual(3);
    expectNoCredentialMaterial(users, 'getAllUsers');
    const admin = users.find((u) => u.user_id === f.adminId)!;
    expect(admin).toMatchObject({ first_name: 'admin', last_name: 'Canary', tenant: f.tenantId });
    expect(Array.isArray(admin.roles)).toBe(true);
  });

  it('getCurrentUser (the /msp/tickets currentUser prop) is credential-free (T006)', async () => {
    await actAs(f.tenantId, f.adminId);
    const current = await q.getCurrentUser();
    expect(current).toMatchObject({ user_id: f.adminId, tenant: f.tenantId });
    expectNoCredentialMaterial(current, 'getCurrentUser');
  });

  it('sibling user actions are credential-free (T020)', async () => {
    await actAs(f.tenantId, f.adminId);
    const basic = await q.getAllUsersBasic(true);
    expectNoCredentialMaterial(basic, 'getAllUsersBasic');
    expect(basic.find((u) => u.user_id === f.managerId)?.first_name).toBe('manager');

    const one = await q.findUserById(f.reportId);
    expect(one?.user_id).toBe(f.reportId);
    expectNoCredentialMaterial(one, 'findUserById');

    const byId = await q.getUserById(f.reportId);
    expect(byId?.user_id).toBe(f.reportId);
    expectNoCredentialMaterial(byId, 'getUserById');

    const many = await q.getMultipleUsersWithRoles([f.adminId, f.managerId]);
    expect(many.map((u) => u.user_id).sort()).toEqual([f.adminId, f.managerId].sort());
    expectNoCredentialMaterial(many, 'getMultipleUsersWithRoles');

    const { getUserWithRoles } = await import('../../../../packages/db/src/lib/getUserWithRoles');
    const withRoles = await getUserWithRoles(f.adminId, f.tenantId);
    expect(withRoles?.user_id).toBe(f.adminId);
    expectNoCredentialMaterial(withRoles, 'getUserWithRoles');
  });

  it('getReportsToSubordinates is credential-free and manager self-service still works (T005)', async () => {
    await actAs(f.tenantId, f.managerId);
    const own = await q.getReportsToSubordinates();
    expect(own.map((u) => u.user_id)).toEqual([f.reportId]);
    expect(own[0]).toMatchObject({ first_name: 'report', reports_to: f.managerId });
    expectNoCredentialMaterial(own, 'getReportsToSubordinates');
  });

  it('both updateClientUser actions return a sanitized DTO and still persist the change (T005/T027)', async () => {
    await actAs(f.tenantId, f.adminId);
    const a = await clientActions.updateClientUser(f.clientUserId, { first_name: 'Renamed', is_inactive: false });
    expect(a).toMatchObject({ user_id: f.clientUserId, first_name: 'Renamed', last_name: 'Canary' });
    expectNoCredentialMaterial(a, 'clientUserActions.updateClientUser');

    const b = await portalActions.updateClientUser(f.clientUserId, { is_inactive: true });
    expect(b).toMatchObject({ user_id: f.clientUserId, is_inactive: true });
    expectNoCredentialMaterial(b, 'portalInvitationActions.updateClientUser');

    const stored = await table(f.tenantId, 'users').where({ user_id: f.clientUserId }).first();
    expect(stored).toMatchObject({ first_name: 'Renamed', is_inactive: true, hashed_password: HASH_CANARY });
  });
});
