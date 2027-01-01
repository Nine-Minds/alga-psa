/**
 * The user-management actions check the caller, on real Postgres with the real
 * permission check, role floor, ownership rule and role writes. Only auth
 * wrapping, seat admission and side effects are stubbed. Uses an isolated
 * schema and drops it afterwards; no application data is read.
 */
import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { describeWithDb } from '../../../test-utils/requireDb';
import { USER_RESPONSE_FIELD_NAMES } from '@alga-psa/types';

const fixture = vi.hoisted(() => ({
  db: null as Knex | null,
  actor: null as any,
  publish: vi.fn(async (..._args: any[]) => undefined),
  admitSeat: vi.fn(async (..._args: any[]) => ({ ok: true })),
}));
vi.mock('@alga-psa/auth', async () => {
  const { runWithTenant } = await import('@alga-psa/db');
  const withAuth = (fn: (...args: any[]) => any) => (...args: any[]) =>
    runWithTenant(fixture.actor.tenant, () => fn(fixture.actor, { tenant: fixture.actor.tenant }, ...args));
  return { withAuth, withOptionalAuth: (fn: unknown) => fn, getCurrentUser: async () => fixture.actor };
});
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: fixture.db }),
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => fixture.db }));
vi.mock('@alga-psa/db/models/userPreferences', () => ({ default: { upsert: async () => undefined } }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishNonCatalogWorkflowEvent: fixture.publish,
  publishEvent: async () => undefined,
  publishWorkflowEvent: async () => undefined,
}));
vi.mock('@alga-psa/core/encryption', () => ({ hashPassword: async () => 'test-hash', verifyPassword: () => true }));
vi.mock('../../../../packages/users/src/lib/internalUserLicenseGuard', async (original) => ({
  ...await original<typeof import('../../../../packages/users/src/lib/internalUserLicenseGuard')>(),
  admitInternalUserSeat: fixture.admitSeat,
  assertInternalUserSeatsWithinLimit: async () => undefined,
  isInternalUserLicenseLimitRejected: () => false,
}));

const { addUser, updateUser, updateUserRoles } =
  await import('../../../../packages/users/src/actions/user-actions/userActions');
const describeDb = await describeWithDb();
const schema = `caller_scope_${randomUUID().replaceAll('-', '')}`;
const tenant = 'tenant-a';

describeDb('user actions caller checks', () => {
  let db: Knex;
  let admin: Knex;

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
    db = knex({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 8 } });
    fixture.db = db;
    await db.schema.createTable('contacts', (table) => {
      table.text('tenant');
      table.text('contact_name_id');
      for (const column of ['email', 'full_name', 'client_id', 'contact_kind']) table.text(column);
      table.boolean('is_inactive').defaultTo(false);
      table.boolean('is_client_admin').notNullable().defaultTo(false);
      table.timestamp('updated_at');
      table.primary(['tenant', 'contact_name_id']);
    });
    await db.schema.createTable('users', (table) => {
      for (const field of [...USER_RESPONSE_FIELD_NAMES, 'hashed_password']) {
        if (['two_factor_enabled', 'two_factor_required_new_device', 'is_google_user', 'is_inactive'].includes(field)) {
          table.boolean(field).defaultTo(false);
        } else if (field === 'user_id') table.text(field).defaultTo(db.raw('gen_random_uuid()::text'));
        else table.text(field);
      }
      table.jsonb('client_portal_entra_metadata');
      table.primary(['tenant', 'user_id']);
    });
    await db.schema.createTable('roles', (table) => {
      table.text('tenant'); table.text('role_id'); table.text('role_name'); table.text('description');
      table.boolean('client'); table.boolean('msp');
      table.text('managed_by'); table.text('system_role_key');
      table.primary(['tenant', 'role_id']);
    });
    await db.schema.createTable('user_roles', (table) => {
      table.text('tenant'); table.text('user_id'); table.text('role_id');
      table.primary(['tenant', 'user_id', 'role_id']);
    });
    await db.schema.createTable('permissions', (table) => {
      table.text('tenant'); table.text('permission_id'); table.text('resource'); table.text('action');
      table.boolean('client'); table.boolean('msp');
      table.primary(['tenant', 'permission_id']);
    });
    await db.schema.createTable('role_permissions', (table) => {
      table.text('tenant'); table.text('role_id'); table.text('permission_id');
      table.primary(['tenant', 'role_id', 'permission_id']);
    });
    await db.schema.createTable('co_managed_seat_assignments', (table) => {
      table.text('tenant'); table.text('user_id'); table.text('state');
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
    vi.clearAllMocks();
    for (const table of ['role_permissions', 'permissions', 'user_roles', 'users', 'contacts', 'roles']) {
      await db(table).del();
    }
    await db('contacts').insert([
      ['contact-admin', 'company-a', true],
      ['contact-member', 'company-a', false],
      ['contact-new', 'company-a', false],
      ['contact-other', 'company-b', false],
      ['contact-free', 'company-b', false],
      ['contact-second', 'company-b', false],
    ].map(([id, client, isAdmin]) => ({
      tenant, contact_name_id: id, client_id: client, is_client_admin: isAdmin,
      email: `${id}@scope.test`, full_name: 'Portal User',
    })));
    await db('roles').insert([
      { tenant, role_id: 'client-admin', role_name: 'Admin', client: true, msp: false },
      { tenant, role_id: 'client-user', role_name: 'User', client: true, msp: false },
      { tenant, role_id: 'msp-role', role_name: 'Admin', client: false, msp: true },
    ]);
    await db('permissions').insert(['create', 'update'].map((action) => ({
      tenant, permission_id: `user-${action}`, resource: 'user', action, client: true, msp: false,
    })));
    await db('role_permissions').insert(['user-create', 'user-update'].map((permissionId) => ({
      tenant, role_id: 'client-admin', permission_id: permissionId,
    })));
    const people = [
      ['portal-admin', 'client', 'contact-admin', 'client-admin'],
      ['portal-member', 'client', 'contact-member', 'client-user'],
      ['other-user', 'client', 'contact-other', 'client-user'],
      ['msp-admin', 'internal', null, 'msp-role'],
    ];
    await db('users').insert(people.map(([id, type, contactId]) => ({
      tenant, user_id: id, user_type: type, contact_id: contactId,
      email: `${id}@scope.test`, username: `${id}@scope.test`,
    })));
    await db('user_roles').insert(people.map(([id, , , roleId]) => ({ tenant, user_id: id, role_id: roleId })));
    fixture.actor = { tenant, user_id: 'portal-admin', user_type: 'client', contact_id: 'contact-admin' };
  });

  const snapshot = async () => ({
    users: await db('users').orderBy('user_id'),
    roles: await db('user_roles').orderBy(['user_id', 'role_id']),
    contacts: await db('contacts').orderBy('contact_name_id'),
  });
  const newUser = (overrides: Record<string, unknown> = {}) => ({
    firstName: 'New', lastName: 'Person', email: 'new@scope.test', password: 'test-password',
    roleId: 'client-user', userType: 'client' as const, contactId: 'contact-new', ...overrides,
  });

  it.each([
    ['user type', { userType: 'internal', roleId: 'msp-role', contactId: undefined }],
    ['contact company', { contactId: 'contact-free' }],
  ])('checks a portal admin creating a user: %s', async (_label, overrides) => {
    const before = await snapshot();

    const result = await addUser(newUser(overrides) as any);

    expect(result).toMatchObject({ success: false, code: 'PERMISSION_DENIED' });
    expect(await snapshot()).toEqual(before);
    expect(fixture.admitSeat).not.toHaveBeenCalled();
    expect(fixture.publish).not.toHaveBeenCalled();
  });

  it('lets a portal admin add a user to their own company', async () => {
    const result = await addUser(newUser());

    expect(result).toMatchObject({ success: true });
    expect(await db('users').where({ email: 'new@scope.test' }).first())
      .toMatchObject({ user_type: 'client', contact_id: 'contact-new' });
  });

  it.each([
    ['target company', 'other-user', ['client-admin']],
    ['each role in a set', 'portal-member', ['client-user', 'msp-role']],
  ])('checks a portal admin changing roles: %s', async (_label, userId, roleIds) => {
    const before = await snapshot();

    const result = await updateUserRoles(userId, roleIds);

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/^Permission denied:/) });
    expect(await snapshot()).toEqual(before);
    expect(fixture.publish).not.toHaveBeenCalled();
  });

  it('lets a portal admin change roles in their own company', async () => {
    await expect(updateUserRoles('portal-member', ['client-admin'])).resolves.toBeUndefined();

    expect(await db('user_roles').where({ user_id: 'portal-member' }).pluck('role_id')).toEqual(['client-admin']);
    expect(await db('contacts').where({ contact_name_id: 'contact-member' }).first())
      .toMatchObject({ is_client_admin: true });
  });

  it('leaves the contact link unchanged on a portal profile update', async () => {
    await updateUser('portal-admin', { first_name: 'Renamed', contact_id: 'contact-free' });

    expect(await db('users').where({ user_id: 'portal-admin' }).first())
      .toMatchObject({ first_name: 'Renamed', contact_id: 'contact-admin' });

    // The session reads the contact link from the user row.
    fixture.actor = {
      ...fixture.actor,
      contact_id: (await db('users').where({ user_id: 'portal-admin' }).first()).contact_id,
    };
    const before = await snapshot();
    fixture.publish.mockClear();

    const result = await addUser(newUser({ contactId: 'contact-second', email: 'second@scope.test' }));

    expect(result).toMatchObject({ success: false, code: 'PERMISSION_DENIED' });
    expect(await snapshot()).toEqual(before);
    expect(fixture.publish).not.toHaveBeenCalled();
  });
});
