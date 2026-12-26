import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { getSecret } from '../../lib/utils/getSecret';

// Mobile in-app account deletion deactivates the caller, so it must respect the
// last-MSP-admin floor. Real Postgres and the real floor; only authentication,
// Apple and the tenant-deletion workflow client are replaced.

const context = vi.hoisted(() => ({ tenant: '', db: null as any, workflowAvailable: true, workflowCalls: [] as any[] }));

// The caller is named by a header so two concurrent requests can be different users.
vi.mock('@/lib/api/middleware/apiAuthMiddleware', () => ({
  authenticateApiKeyRequest: vi.fn(async (req: any) => {
    req.context = { tenant: context.tenant, userId: req.headers.get('x-test-user') };
    return req;
  }),
}));
vi.mock('@/lib/db/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/db/db')>(),
  getConnection: vi.fn(async () => context.db),
}));
vi.mock('@/lib/mobileAuth/appleSignIn', () => ({
  decryptAppleRefreshToken: vi.fn(async () => null),
  revokeAppleRefreshToken: vi.fn(),
}));
vi.mock('@ee/lib/tenant-management/workflowClient', () => ({
  startTenantDeletionWorkflow: vi.fn(async (input: any) => {
    context.workflowCalls.push(input);
    return context.workflowAvailable ? { available: true, workflowId: 'wf-test' } : { available: false };
  }),
}));

import { POST } from '@/app/api/v1/mobile/account/delete/route';

let db: Knex;
const databaseName = `mobile_account_delete_floor_test_${randomUUID().replaceAll('-', '')}`;

beforeAll(async () => {
  db = await createTestDbConnection({ databaseName, runSeeds: false });
  context.db = db;
  process.env.DB_NAME_SERVER = databaseName;
}, 180_000);

afterAll(async () => {
  await db?.destroy();
  const admin = knex({ client: 'pg', connection: {
    host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER_ADMIN || 'postgres',
    password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'), database: 'postgres',
  }, pool: { min: 0, max: 1 } });
  try {
    await admin.raw('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()', [databaseName]);
    await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]);
  }
  finally { await admin.destroy(); }
});

beforeEach(() => {
  context.workflowAvailable = true;
  context.workflowCalls = [];
});

async function seedTenant(billingSource: 'stripe' | 'apple_iap' = 'stripe'): Promise<string> {
  const tenant = randomUUID();
  await db('tenants').insert({ tenant, client_name: 'Delete floor test', email: `${tenant}@example.test`,
    product_code: 'psa', billing_source: billingSource });
  return tenant;
}

async function seedRole(tenant: string, name: string, systemRoleKey: string | null = null): Promise<string> {
  const roleId = randomUUID();
  await db('roles').insert({ tenant, role_id: roleId, role_name: name, msp: true, client: false, system_role_key: systemRoleKey });
  return roleId;
}

const seedAdminRole = (tenant: string) => seedRole(tenant, 'Admin', 'msp_admin');

async function seedUser(tenant: string, options: { roleId?: string; inactive?: boolean; userType?: 'internal' | 'client' } = {}): Promise<string> {
  const userId = randomUUID();
  await db('users').insert({
    tenant, user_id: userId, username: userId, email: `${userId}@example.test`, first_name: 'Test', last_name: 'User',
    user_type: options.userType ?? 'internal', hashed_password: 'unused', is_inactive: options.inactive ?? false,
  });
  if (options.roleId) await db('user_roles').insert({ tenant, user_id: userId, role_id: options.roleId });
  await db('api_keys').insert({ tenant, user_id: userId, api_key: randomUUID() });
  return userId;
}

async function deleteAccount(userId: string) {
  const res = await POST(new Request('http://localhost/api/v1/mobile/account/delete', {
    method: 'POST', headers: { 'x-test-user': userId },
  }) as never);
  return { status: res.status, body: await res.json() };
}

async function stateOf(userId: string) {
  const user = await db('users').where({ tenant: context.tenant, user_id: userId }).first('is_inactive');
  const key = await db('api_keys').where({ tenant: context.tenant, user_id: userId }).first('active');
  return { inactive: user.is_inactive, keyActive: key.active };
}

const UNTOUCHED = { inactive: false, keyActive: true };
const DEACTIVATED = { inactive: true, keyActive: false };

async function expectLastAdminRefusal(userId: string) {
  const { status, body } = await deleteAccount(userId);
  expect(status).toBe(409);
  expect(body.error).toMatchObject({ code: 'CONFLICT', details: { reason: 'last_msp_admin' } });
  expect(await stateOf(userId)).toEqual(UNTOUCHED);
  expect(context.workflowCalls).toEqual([]);
}

it('refuses a sole admin while a technician remains', async () => {
  context.tenant = await seedTenant();
  const admin = await seedUser(context.tenant, { roleId: await seedAdminRole(context.tenant) });
  await seedUser(context.tenant, { roleId: await seedRole(context.tenant, 'Technician') });

  await expectLastAdminRefusal(admin);
});

it('does not count a custom role named "Admin" without the system key', async () => {
  context.tenant = await seedTenant();
  const admin = await seedUser(context.tenant, { roleId: await seedRole(context.tenant, 'Owner', 'msp_admin') });
  await seedUser(context.tenant, { roleId: await seedRole(context.tenant, 'Admin') });

  await expectLastAdminRefusal(admin);
});

it('does not count an inactive second admin', async () => {
  context.tenant = await seedTenant();
  const adminRole = await seedAdminRole(context.tenant);
  const admin = await seedUser(context.tenant, { roleId: adminRole });
  await seedUser(context.tenant, { roleId: adminRole, inactive: true });

  await expectLastAdminRefusal(admin);
});

it('does not count an active admin of another tenant', async () => {
  const other = await seedTenant();
  await seedUser(other, { roleId: await seedAdminRole(other) });
  context.tenant = await seedTenant();
  const admin = await seedUser(context.tenant, { roleId: await seedAdminRole(context.tenant) });

  await expectLastAdminRefusal(admin);
});

it('lets only one of two concurrently deleting admins through', async () => {
  context.tenant = await seedTenant();
  const adminRole = await seedAdminRole(context.tenant);
  const first = await seedUser(context.tenant, { roleId: adminRole });
  const second = await seedUser(context.tenant, { roleId: adminRole });

  // The pool gives each request's transaction its own connection.
  const results = await Promise.all([deleteAccount(first), deleteAccount(second)]);

  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const states = [await stateOf(first), await stateOf(second)];
  expect(states.filter((s) => !s.inactive)).toEqual([UNTOUCHED]);
});

it('deactivates one of two active admins and leaves the other alone', async () => {
  context.tenant = await seedTenant();
  const adminRole = await seedAdminRole(context.tenant);
  const caller = await seedUser(context.tenant, { roleId: adminRole });
  const other = await seedUser(context.tenant, { roleId: adminRole });

  expect((await deleteAccount(caller)).status).toBe(200);
  expect(await stateOf(caller)).toEqual(DEACTIVATED);
  expect(await stateOf(other)).toEqual(UNTOUCHED);
});

it('lets a technician delete their account while an admin remains', async () => {
  context.tenant = await seedTenant();
  const admin = await seedUser(context.tenant, { roleId: await seedAdminRole(context.tenant) });
  const technician = await seedUser(context.tenant, { roleId: await seedRole(context.tenant, 'Technician') });

  expect((await deleteAccount(technician)).status).toBe(200);
  expect(await stateOf(technician)).toEqual(DEACTIVATED);
  expect(await stateOf(admin)).toEqual(UNTOUCHED);
});

it('deletes the tenant for an Apple sole admin when the workflow is available', async () => {
  context.tenant = await seedTenant('apple_iap');
  const admin = await seedUser(context.tenant, { roleId: await seedAdminRole(context.tenant) });

  const { status, body } = await deleteAccount(admin);

  expect(status).toBe(200);
  expect(body).toMatchObject({ tenantDeleted: true, tenantDeletionWorkflowId: 'wf-test' });
  expect(await stateOf(admin)).toEqual(DEACTIVATED);
  expect(context.workflowCalls).toHaveLength(1);
});

it('rolls an Apple sole admin back when the workflow is unavailable', async () => {
  context.tenant = await seedTenant('apple_iap');
  context.workflowAvailable = false;
  const admin = await seedUser(context.tenant, { roleId: await seedAdminRole(context.tenant) });

  const { status, body } = await deleteAccount(admin);

  expect(status).toBe(503);
  expect(body.error.code).toBe('TENANT_DELETION_UNAVAILABLE');
  expect(await stateOf(admin)).toEqual(UNTOUCHED);
});

it('never deletes the tenant for a client user, even with no active internal users', async () => {
  context.tenant = await seedTenant('apple_iap');
  await seedUser(context.tenant, { roleId: await seedAdminRole(context.tenant), inactive: true });
  const clientUser = await seedUser(context.tenant, { userType: 'client' });

  const { status, body } = await deleteAccount(clientUser);

  expect(status).toBe(200);
  expect(body.tenantDeleted).toBe(false);
  expect(await stateOf(clientUser)).toEqual(DEACTIVATED);
  expect(context.workflowCalls).toEqual([]);
});
