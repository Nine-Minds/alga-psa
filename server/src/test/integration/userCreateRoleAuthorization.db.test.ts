/**
 * Creating a user grants roles, so it goes through the same role-assignment policy as assigning
 * them (authorizeRoleAssignment). Drives the two creation entry points against real tables:
 * the addUser server action and UserService.createUsingTransaction (reached through create,
 * bulkCreateUsers and the invitation path). The policy, role lookups and user/role writes run
 * their production implementations; only session lookup, seat admission and presentation/audit
 * side effects are stubbed. Uses an isolated schema and drops it afterwards.
 *
 * Carve-outs that must keep working: the system context and invitation acceptance (no human
 * actor), and MSP staff creating a pure client-portal user.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { describeWithDb } from '../../../test-utils/requireDb';
import { USER_RESPONSE_FIELD_NAMES } from '@alga-psa/types';
import { createSystemContext, runAsSystem } from '@alga-psa/db';

const fixture = vi.hoisted(() => ({ db: null as Knex | null, caller: null as any, tenant: 'tenant-a' }));
vi.mock('@alga-psa/auth', () => ({
  verifyAuthenticator: () => true,
  hasPermission: async () => true,
  withAuth: (fn: any) => async (...args: any[]) => fn(fixture.caller, { tenant: fixture.tenant }, ...args),
  withOptionalAuth: (fn: unknown) => fn,
}));
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: fixture.db, tenant: fixture.tenant }),
  withAdminTransaction: async (fn: (trx: Knex.Transaction) => Promise<unknown>) => fixture.db!.transaction(fn),
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => fixture.db }));
vi.mock('@alga-psa/user-composition/lib/permissions', () => ({
  hasPermission: async () => true,
  throwPermissionError: (action: string, info?: string) => {
    throw new Error(`Permission denied: ${action}${info ? `. ${info}` : ''}`);
  },
}));
vi.mock('@alga-psa/db/models/userPreferences', () => ({ default: { upsert: async () => undefined } }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishNonCatalogWorkflowEvent: async () => undefined }));
vi.mock('@alga-psa/core/encryption', () => ({ hashPassword: async () => 'test-hash', verifyPassword: () => true }));
vi.mock('../../../../packages/users/src/lib/internalUserLicenseGuard', async (original) => ({
  ...await original<typeof import('../../../../packages/users/src/lib/internalUserLicenseGuard')>(),
  admitInternalUserSeat: async () => ({ ok: true }),
  assertInternalUserSeatsWithinLimit: async () => undefined,
  isInternalUserLicenseLimitRejected: () => false,
}));

const { UserService } = await import('../../../../packages/users/src/services/UserService');
const { addUser } = await import('../../../../packages/users/src/actions/user-actions/userActions');
const describeDb = await describeWithDb();
const slot = path.basename(process.cwd()).match(/mc\d+$/)?.[0]
  ?? path.basename(path.resolve(__dirname, '../../../..')).match(/mc\d+$/)?.[0] ?? 'ci';
const schema = `user_create_roles_${randomUUID().replaceAll('-', '')}_${slot}`;
const tenant = 'tenant-a';

describeDb('user creation enforces the role-assignment policy', () => {
  let db: Knex;
  let admin: Knex;
  let service: any;

  const actor = (userId: string, via: string | null = null) =>
    ({ tenant, userId, viaPrincipalUserId: via, user: { user_id: userId } }) as any;
  const userRow = (user_id: string) => ({ tenant, user_id, user_type: 'internal', is_inactive: false });
  const rolesOfEmail = async (email: string) => {
    const user = await db('users').where({ tenant, email }).first();
    return user ? (await db('user_roles').where({ tenant, user_id: user.user_id }).pluck('role_id')).sort() : null;
  };
  const payload = (suffix: string, roleIds: string[], extra = {}) => ({
    username: suffix, email: `${suffix}@create-roles.test`, password: 'test-password',
    user_type: 'internal', role_ids: roleIds, ...extra,
  });
  const addAs = async (userId: string, suffix: string, roleId: string, extra = {}) => {
    fixture.caller = { user_id: userId, tenant, user_type: 'internal' };
    return addUser({
      firstName: 'New', lastName: suffix, email: `${suffix}@create-roles.test`, password: 'test-password',
      roleId, userType: 'internal', ...extra,
    });
  };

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
    await db.schema.createTable('clients', (t) => { t.text('tenant'); t.text('client_id'); t.primary(['tenant', 'client_id']); });
    await db.schema.createTable('contacts', (t) => {
      t.text('tenant'); t.text('contact_name_id');
      for (const column of ['email', 'full_name', 'client_id', 'contact_kind']) t.text(column);
      t.boolean('is_inactive').defaultTo(false);
      t.boolean('is_client_admin').notNullable().defaultTo(false);
      t.timestamp('updated_at');
      t.primary(['tenant', 'contact_name_id']);
    });
    await db.schema.createTable('users', (t) => {
      for (const field of [...USER_RESPONSE_FIELD_NAMES, 'hashed_password']) {
        if (['two_factor_enabled', 'two_factor_required_new_device', 'is_google_user', 'is_inactive'].includes(field)) {
          t.boolean(field).defaultTo(false);
        } else if (field === 'user_id') t.text(field).defaultTo(db.raw('gen_random_uuid()::text'));
        else t.text(field);
      }
      t.jsonb('client_portal_entra_metadata');
      t.primary(['tenant', 'user_id']);
    });
    await db.schema.createTable('roles', (t) => {
      t.text('tenant'); t.text('role_id'); t.text('role_name'); t.text('description'); t.boolean('client'); t.boolean('msp');
      t.text('managed_by'); t.text('system_role_key');
      t.primary(['tenant', 'role_id']);
    });
    await db.schema.createTable('permissions', (t) => {
      t.text('tenant'); t.text('permission_id'); t.text('resource'); t.text('action'); t.boolean('client'); t.boolean('msp');
      t.primary(['tenant', 'permission_id']);
    });
    await db.schema.createTable('role_permissions', (t) => { t.text('tenant'); t.text('role_id'); t.text('permission_id'); });
    await db.schema.createTable('co_managed_seat_assignments', (t) => { t.text('tenant'); t.text('user_id'); t.text('state'); });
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

  beforeEach(async () => {
    for (const t of ['user_roles', 'role_permissions', 'permissions', 'roles', 'users', 'contacts', 'clients']) await db(t).del();
    const perm = (resource: string, action: string) => ({ tenant, permission_id: `${resource}:${action}`, resource, action, msp: true, client: false });
    await db('permissions').insert([
      perm('user', 'create'), perm('user', 'read'), perm('user', 'update'), perm('ticket', 'read'),
      perm('security_settings', 'update'), perm('security_settings', 'read'),
    ]);
    await db('roles').insert([
      { tenant, role_id: 'r-admin', role_name: 'Admin', msp: true, client: false },
      { tenant, role_id: 'r-creator', role_name: 'UserCreator', msp: true, client: false },
      { tenant, role_id: 'r-tech', role_name: 'Technician', msp: true, client: false },
      { tenant, role_id: 'r-portal', role_name: 'Portal User', msp: false, client: true },
    ]);
    const grant = (role: string, ...ids: string[]) => ids.map((permission_id) => ({ tenant, role_id: role, permission_id }));
    await db('role_permissions').insert([
      ...grant('r-admin', 'user:create', 'user:read', 'user:update', 'ticket:read', 'security_settings:update', 'security_settings:read'),
      ...grant('r-creator', 'user:create', 'user:read', 'ticket:read'),
      ...grant('r-tech', 'ticket:read'),
    ]);
    await db('users').insert(['admin', 'creator'].map(userRow));
    await db('user_roles').insert([
      { tenant, user_id: 'admin', role_id: 'r-admin' },
      { tenant, user_id: 'creator', role_id: 'r-creator' },
    ]);
    service = new UserService();
    service.getKnex = async () => ({ knex: db });
    service.ensurePermission = vi.fn(async () => undefined);
    service.emailExistsInAnotherTenant = async () => false;
    service.createDefaultUserPreferences = async () => undefined;
    service.logUserActivity = async () => undefined;
    service.enhanceUsersWithDetails = async (users: unknown[]) => users;
  });

  describe('addUser', () => {
    it('refuses a user:create-only actor creating an Admin, and creates nothing', async () => {
      const result = await addAs('creator', 'new-admin', 'r-admin');
      expect(result).toMatchObject({ success: false, code: 'PERMISSION_DENIED' });
      expect(await rolesOfEmail('new-admin@create-roles.test')).toBeNull();
    });

    it('lets an Admin create an Admin', async () => {
      const result = await addAs('admin', 'new-admin', 'r-admin');
      expect(result).toMatchObject({ success: true });
      expect(await rolesOfEmail('new-admin@create-roles.test')).toEqual(['r-admin']);
    });
  });

  describe('UserService.create', () => {
    it('refuses a user:create-only actor creating an Admin, and creates nothing', async () => {
      await expect(service.create(payload('new-admin', ['r-admin']), actor('creator'))).rejects.toMatchObject({ name: 'ForbiddenError' });
      expect(await rolesOfEmail('new-admin@create-roles.test')).toBeNull();
    });

    it('lets an Admin create an Admin', async () => {
      await service.create(payload('new-admin', ['r-admin']), actor('admin'));
      expect(await rolesOfEmail('new-admin@create-roles.test')).toEqual(['r-admin']);
    });

    it('checks the act-as principal as well: an Admin acting for a user:create-only principal is refused', async () => {
      await expect(service.create(payload('via-admin', ['r-admin']), actor('admin', 'creator'))).rejects.toMatchObject({ name: 'ForbiddenError' });
      expect(await rolesOfEmail('via-admin@create-roles.test')).toBeNull();
    });

    it('bulk create refuses the same escalation and rolls the batch back', async () => {
      await expect(service.bulkCreateUsers(
        [payload('bulk-ok', ['r-tech']), payload('bulk-admin', ['r-admin'])], actor('creator'),
      )).rejects.toMatchObject({ name: 'ForbiddenError' });
      expect(await rolesOfEmail('bulk-ok@create-roles.test')).toBeNull();
      expect(await rolesOfEmail('bulk-admin@create-roles.test')).toBeNull();
    });
  });

  describe('flows with no human actor keep working', () => {
    it('system context creates an Admin', async () => {
      const created = await runAsSystem('test user creation', async () =>
        service.create(payload('system-admin', ['r-admin']), createSystemContext(tenant)));
      expect(created).toBeTruthy();
      expect(await rolesOfEmail('system-admin@create-roles.test')).toEqual(['r-admin']);
    });

    it('invitation acceptance creates the invited user under the system context', async () => {
      const result = await runAsSystem('test invitation acceptance', async () =>
        db.transaction((trx) => service.createFromInvitation(
          payload('invitee', ['r-tech']), createSystemContext(tenant), trx, 'invite-token')));
      expect(result.user).toBeTruthy();
      expect(await rolesOfEmail('invitee@create-roles.test')).toEqual(['r-tech']);
    });
  });
});
