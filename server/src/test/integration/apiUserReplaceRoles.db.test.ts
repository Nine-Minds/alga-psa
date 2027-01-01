/**
 * ApiUserController.replaceRoles (PUT /users/:id/roles) enforces the shared role-assignment
 * policy (F019 extra site; T008/T022). Drives the real controller handler against Postgres
 * in an isolated schema that is dropped afterwards.
 */
import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { describeWithDb } from '../../../test-utils/requireDb';

const fixture = vi.hoisted(() => ({ db: null as Knex | null }));
vi.mock('@alga-psa/auth', () => ({
  verifyAuthenticator: () => true,
  withAuth: (fn: unknown) => fn,
  withOptionalAuth: (fn: unknown) => fn,
}));
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: fixture.db }),
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => fixture.db }));
vi.mock('../../lib/db/db', async (original) => ({
  ...await original<any>(),
  getConnection: async () => fixture.db,
}));
vi.mock('@alga-psa/core/encryption', () => ({ hashPassword: async () => 'h', verifyPassword: async () => true }));
vi.mock('@alga-psa/db/models/userPreferences', () => ({ default: { upsert: async () => undefined } }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishNonCatalogWorkflowEvent: async () => undefined }));

const { ApiUserController } = await import('../../lib/api/controllers/ApiUserController');
const describeDb = await describeWithDb();
const schema = `replace_roles_${randomUUID().replaceAll('-', '')}`;
const tenant = 'tenant-a';

describeDb('ApiUserController.replaceRoles role-assignment policy', () => {
  let db: Knex;
  let admin: Knex;
  let current: { userId: string; via: string | null; target: string };

  class TestController extends (ApiUserController as any) {
    async authenticate() {
      const context = {
        tenant, userId: current.userId, viaPrincipalUserId: current.via,
        user: { user_id: current.userId, tenant, user_type: 'internal' },
      };
      return { context, params: Promise.resolve({ id: current.target }) };
    }
    async checkPermission() { /* route-level user:update is exercised elsewhere; the policy is under test */ }
    async extractIdFromPath() { return current.target; }
  }

  beforeAll(async () => {
    const connection = {
      host: process.env.DB_HOST || '127.0.0.1',
      port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER_ADMIN || 'postgres',
      password: process.env.DB_PASSWORD_ADMIN || 'postgres',
      database: process.env.DB_NAME_SERVER || 'postgres',
      application_name: schema,
    };
    admin = knex({ client: 'pg', connection });
    await admin.schema.createSchema(schema);
    db = knex({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 4 } });
    fixture.db = db;
    await db.schema.createTable('users', (t) => {
      t.text('tenant'); t.text('user_id'); t.text('user_type'); t.text('hashed_password'); t.timestamp('updated_at'); t.text('contact_id');
      t.boolean('is_inactive').defaultTo(false);
      t.primary(['tenant', 'user_id']);
    });
    await db.schema.createTable('roles', (t) => {
      t.text('tenant'); t.text('role_id'); t.text('role_name'); t.text('description'); t.boolean('client'); t.boolean('msp');
      // The last-admin floor identifies the MSP Admin role by this key; the managed-role guard reads managed_by.
      t.text('system_role_key'); t.text('managed_by');
      t.primary(['tenant', 'role_id']);
    });
    await db.schema.createTable('permissions', (t) => {
      t.text('tenant'); t.text('permission_id'); t.text('resource'); t.text('action'); t.boolean('client'); t.boolean('msp');
      t.primary(['tenant', 'permission_id']);
    });
    await db.schema.createTable('role_permissions', (t) => {
      t.text('tenant'); t.text('role_id'); t.text('permission_id');
    });
    await db.schema.createTable('contacts', (t) => {
      t.text('tenant'); t.text('contact_name_id'); t.boolean('is_client_admin').notNullable().defaultTo(false);
      t.text('client_id'); t.text('email'); t.text('full_name'); t.text('contact_kind');
      t.boolean('is_inactive').defaultTo(false); t.timestamp('updated_at');
    });
    await db.schema.createTable('co_managed_seat_assignments', (t) => {
      t.text('tenant'); t.text('user_id'); t.text('state');
    });
    await db.schema.createTable('user_roles', (t) => {
      t.text('tenant'); t.text('user_id'); t.text('role_id');
      t.primary(['tenant', 'user_id', 'role_id']);
    });
  });

  afterAll(async () => {
    await db?.destroy();
    if (admin) {
      await admin.schema.dropSchemaIfExists(schema, true);
      await admin.destroy();
    }
  });


  const perm = (resource: string, action: string) => ({ tenant, permission_id: `${resource}:${action}`, resource, action, msp: true, client: false });
  const rolesOf = async (userId: string) => (await db('user_roles').where({ user_id: userId }).pluck('role_id')).sort();
  const put = async (userId: string, target: string, role_ids: string[], via: string | null = null) => {
    current = { userId, via, target };
    const controller: any = new TestController();
    controller.userService.getKnex = async () => ({ knex: db });
    const req = new NextRequest('http://localhost/api/v1/users/x/roles', { method: 'PUT', body: JSON.stringify({ role_ids }) });
    return controller.replaceRoles()(req);
  };

  beforeEach(async () => {
    for (const t of ['user_roles', 'role_permissions', 'permissions', 'roles', 'users']) await db(t).del();
    await db('permissions').insert([
      perm('user', 'update'), perm('user', 'admin'), perm('user', 'read'),
      perm('security_settings', 'update'), perm('security_settings', 'read'), perm('ticket', 'read'),
      perm('client', 'update'),
      { tenant, permission_id: 'portal:read', resource: 'portal', action: 'read', msp: false, client: true },
    ]);
    await db('roles').insert([
      { tenant, role_id: 'r-admin', role_name: 'Admin', msp: true, client: false },
      { tenant, role_id: 'r-useradmin', role_name: 'UserManager', msp: true, client: false },
      { tenant, role_id: 'r-tech', role_name: 'Technician', msp: true, client: false },
      { tenant, role_id: 'r-clientmgr', role_name: 'ClientManager', msp: true, client: false },
      { tenant, role_id: 'r-portal', role_name: 'Portal User', msp: false, client: true },
    ]);
    const grant = (role: string, ...ids: string[]) => ids.map((permission_id) => ({ tenant, role_id: role, permission_id }));
    await db('role_permissions').insert([
      ...grant('r-admin', 'user:update', 'user:admin', 'user:read', 'security_settings:update', 'security_settings:read', 'ticket:read'),
      ...grant('r-useradmin', 'user:update', 'user:read', 'ticket:read'),
      ...grant('r-tech', 'ticket:read'),
      // client:update (no user:update, no security_settings:*); user:read only for the response read-back
      ...grant('r-clientmgr', 'client:update', 'user:read', 'ticket:read'),
      ...grant('r-portal', 'portal:read'),
    ]);
    await db('users').insert(['admin', 'admin2', 'manager', 'victim', 'clientmgr'].map((user_id) => ({ tenant, user_id, user_type: 'internal', hashed_password: 'x' })));
    await db('users').insert({ tenant, user_id: 'portaluser', user_type: 'client', hashed_password: 'x' });
    await db('user_roles').insert([
      { tenant, user_id: 'admin', role_id: 'r-admin' },
      { tenant, user_id: 'admin2', role_id: 'r-admin' },
      { tenant, user_id: 'manager', role_id: 'r-useradmin' }, // user:update only
      { tenant, user_id: 'victim', role_id: 'r-tech' },
      { tenant, user_id: 'clientmgr', role_id: 'r-clientmgr' },
    ]);
  });

  it('rejects self-elevation by a user:update-only actor', async () => {
    const res = await put('manager', 'manager', ['r-admin']);
    expect(res.status).toBe(403);
    expect(await rolesOf('manager')).toEqual(['r-useradmin']);
  });

  it('rejects a user:update-only actor assigning Admin to another user', async () => {
    const res = await put('manager', 'victim', ['r-admin']);
    expect(res.status).toBe(403);
    expect(await rolesOf('victim')).toEqual(['r-tech']);
  });

  it('rejects an act-as principal lacking assignment authority even when the effective user is an admin', async () => {
    const res = await put('admin', 'victim', ['r-admin'], 'manager');
    expect(res.status).toBe(403);
    expect(await rolesOf('victim')).toEqual(['r-tech']);
  });

  it('accepts an authorised actor, and a delegated subset assignment', async () => {
    expect((await put('admin', 'victim', ['r-admin'])).status).toBe(200);
    expect(await rolesOf('victim')).toEqual(['r-admin']);
    expect((await put('manager', 'victim', ['r-tech'])).status).toBe(200);
    expect(await rolesOf('victim')).toEqual(['r-tech']);
    expect((await put('admin', 'victim', ['r-useradmin'], 'admin2')).status).toBe(200);
    expect(await rolesOf('victim')).toEqual(['r-useradmin']);
  });

  it('lets an MSP user holding client:update (not user:update) assign a pure client role to a portal user', async () => {
    const res = await put('clientmgr', 'portaluser', ['r-portal']);
    expect(res.status).toBe(200);
    expect(await rolesOf('portaluser')).toEqual(['r-portal']);
  });

  it('still refuses that client:update caller an MSP role', async () => {
    const res = await put('clientmgr', 'victim', ['r-admin']);
    expect(res.status).toBe(403);
    expect(await rolesOf('victim')).toEqual(['r-tech']);
    const self = await put('clientmgr', 'clientmgr', ['r-admin']);
    expect(self.status).toBe(403);
  });
});
