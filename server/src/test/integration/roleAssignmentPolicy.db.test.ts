/**
 * Role-assignment policy (mechanism D/E; F004, F017-F020, F013, F019; T007, T008, T022).
 * Real Postgres in an isolated schema that is dropped afterwards. UserService runs its
 * production role/permission checks (only seat/activity side effects are stubbed).
 */
import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { describeWithDb } from '../../../test-utils/requireDb';
import { runWithTenant, authorizeRoleAssignment, filterRolesVisibleToUser } from '@alga-psa/db';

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
vi.mock('@alga-psa/core/encryption', () => ({ hashPassword: async () => 'new-hash', verifyPassword: async () => true }));
vi.mock('@alga-psa/db/models/userPreferences', () => ({ default: { upsert: async () => undefined } }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishNonCatalogWorkflowEvent: async () => undefined }));

const { UserService } = await import('../../../../packages/users/src/services/UserService');
const describeDb = await describeWithDb();
const schema = `role_policy_${randomUUID().replaceAll('-', '')}`;
const tenant = 'tenant-a';

describeDb('role-assignment policy', () => {
  let db: Knex;
  let admin: Knex;
  let service: any;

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
    // changePassword revokes remember-device tokens (F007) once the authorization check passes.
    await db.schema.createTable('remember_device_tokens', (t) => {
      t.text('tenant').notNullable(); t.text('user_id').notNullable(); t.text('token_hash').notNullable();
      t.text('user_agent'); t.timestamp('created_at').defaultTo(db.fn.now()); t.timestamp('expires_at').notNullable();
      t.timestamp('last_used_at'); t.timestamp('revoked_at');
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

  beforeEach(async () => {
    for (const t of ['user_roles', 'role_permissions', 'permissions', 'roles', 'users']) await db(t).del();
    await db('permissions').insert([
      perm('user', 'update'), perm('user', 'admin'), perm('user', 'read'),
      perm('security_settings', 'update'), perm('security_settings', 'read'), perm('ticket', 'read'),
    ]);
    await db('roles').insert([
      { tenant, role_id: 'r-admin', role_name: 'Admin', msp: true, client: false },
      { tenant, role_id: 'r-useradmin', role_name: 'UserManager', msp: true, client: false },
      { tenant, role_id: 'r-tech', role_name: 'Technician', msp: true, client: false },
    ]);
    const grant = (role: string, ...ids: string[]) => ids.map((permission_id) => ({ tenant, role_id: role, permission_id }));
    await db('role_permissions').insert([
      ...grant('r-admin', 'user:update', 'user:admin', 'user:read', 'security_settings:update', 'security_settings:read', 'ticket:read'),
      ...grant('r-useradmin', 'user:update', 'user:read', 'ticket:read'),
      ...grant('r-tech', 'ticket:read'),
    ]);
    await db('users').insert(['admin', 'manager', 'tech', 'victim', 'principal'].map((user_id) => ({ tenant, user_id, user_type: 'internal', hashed_password: 'old-hash' })));
    await db('user_roles').insert([
      { tenant, user_id: 'admin', role_id: 'r-admin' },
      { tenant, user_id: 'manager', role_id: 'r-useradmin' }, // user:update only
      { tenant, user_id: 'tech', role_id: 'r-tech' },
      { tenant, user_id: 'victim', role_id: 'r-tech' },
      { tenant, user_id: 'principal', role_id: 'r-useradmin' },
    ]);
    service = new UserService();
    service.getKnex = async () => ({ knex: db });
    service.logUserActivity = async () => undefined;
  });

  const decide = (userId: string, roles: string[], via?: string) =>
    runWithTenant(tenant, () => db.transaction((trx) => authorizeRoleAssignment(trx, tenant, { userId, viaPrincipalUserId: via ?? null }, roles)));
  const ctx = (userId: string, via?: string) => ({ tenant, userId, user: { user_id: userId, tenant, user_type: 'internal' }, viaPrincipalUserId: via ?? null }) as any;
  const rolesOf = async (userId: string) => (await db('user_roles').where({ user_id: userId }).pluck('role_id')).sort();

  it('T008: a user:update-only user cannot assign Admin to anyone, including themselves', async () => {
    expect(await decide('manager', ['r-admin'])).toMatchObject({ allowed: false, reason: 'exceeds_authority' });
    // self-elevation is the same decision: the target is irrelevant, authority is what is added
    expect(await decide('manager', ['r-admin'])).toMatchObject({ allowed: false });
  });

  it('T008: security_settings:update holders and delegated-subset assignments are allowed', async () => {
    expect(await decide('admin', ['r-admin'])).toEqual({ allowed: true });
    expect(await decide('manager', ['r-tech'])).toEqual({ allowed: true });
    expect(await decide('tech', ['r-tech'])).toMatchObject({ allowed: false, reason: 'permission_denied' });
  });

  it('T008: getRoles scoping lists privileged roles only to callers who can hold them', async () => {
    const all = await db('roles').select('role_id');
    const ids = async (u: string) => (await runWithTenant(tenant, () => db.transaction((trx) => filterRolesVisibleToUser(trx, tenant, u, all)))).map((r: any) => r.role_id).sort();
    expect(await ids('admin')).toEqual(['r-admin', 'r-tech', 'r-useradmin']);
    expect(await ids('manager')).toEqual(['r-tech', 'r-useradmin']);
    expect(await ids('tech')).toEqual(['r-tech']);
  });

  it('T008/T022: UserService.assignRoles rejects escalation, accepts authorised sets', async () => {
    await expect(service.assignRoles('manager', ['r-admin'], ctx('manager'))).rejects.toThrow(/more access/);
    await expect(service.assignRoles('victim', ['r-admin'], ctx('manager'))).rejects.toThrow(/more access/);
    expect(await rolesOf('victim')).toEqual(['r-tech']);
    await service.assignRoles('victim', ['r-useradmin'], ctx('manager'));
    expect(await rolesOf('victim')).toEqual(['r-useradmin']);
    await service.assignRoles('victim', ['r-admin'], ctx('admin'));
    expect(await rolesOf('victim')).toEqual(['r-admin']);
  });

  it('T022: an act-as principal lacking authority cannot assign roles even if the effective user has it', async () => {
    // effective user = admin (full authority), via principal = tech (no user:update)
    await expect(service.assignRoles('victim', ['r-tech'], ctx('admin', 'tech'))).rejects.toThrow(/Permission denied/);
    // principal = manager holds user:update, but not authority for Admin
    await expect(service.assignRoles('victim', ['r-admin'], ctx('admin', 'manager'))).rejects.toThrow(/more access/);
    // both subjects authorised
    await service.assignRoles('victim', ['r-tech'], ctx('admin', 'admin'));
    await service.assignRoles('victim', ['r-useradmin'], ctx('admin', 'principal'));
    expect(await rolesOf('victim')).toEqual(['r-useradmin']);
  });

  it('T007: act-as principal without user:admin cannot reset another user\'s password', async () => {
    const data = { user_id: 'victim', new_password: 'Sup3rSecret!pw' } as any;
    // effective user has user:admin, principal has only user:update
    await expect(service.changePassword(data, ctx('admin', 'principal'))).rejects.toThrow(/Permission denied|administrators/);
    expect((await db('users').where({ user_id: 'victim' }).first()).hashed_password).toBe('old-hash');
    // both hold user:admin -> succeeds
    await service.changePassword(data, ctx('admin', 'admin'));
    expect((await db('users').where({ user_id: 'victim' }).first()).hashed_password).toBe('new-hash');
  });

  it('T007: without a via principal, the effective user alone decides; non-admin is refused', async () => {
    const data = { user_id: 'victim', new_password: 'Sup3rSecret!pw' } as any;
    await expect(service.changePassword(data, ctx('manager'))).rejects.toThrow(/administrators/);
    await service.changePassword(data, ctx('admin'));
    expect((await db('users').where({ user_id: 'victim' }).first()).hashed_password).toBe('new-hash');
  });
});
