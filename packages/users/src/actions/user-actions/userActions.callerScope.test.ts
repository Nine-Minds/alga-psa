/**
 * User creation, role updates, profile updates and role reads check the caller.
 * The shared client-portal role policy runs for real over an in-memory
 * transaction; the database behaviour is covered by
 * server/src/test/integration/userActionsCallerScope.db.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;

const state = vi.hoisted(() => {
  const world: { actor: any; tables: Record<string, any[]>; writes: string[] } = {
    actor: null,
    tables: {},
    writes: [],
  };
  const column = (name: string) => name.split('.').pop()!;
  const tableName = (name: string) => name.split(' as ')[0];

  function query(tableRef: string) {
    const table = tableName(tableRef);
    const filters: Array<(row: any) => boolean> = [];
    const joins: Array<{ table: string; left: string; right: string }> = [];
    const rows = () => {
      let found: any[] = (world.tables[table] ?? []).map((row) => ({ ...row }));
      for (const join of joins) {
        found = found.flatMap((row) => (world.tables[join.table] ?? [])
          .filter((other) => other[column(join.right)] === row[column(join.left)])
          .map((other) => ({ ...row, ...other })));
      }
      return found.filter((row) => filters.every((filter) => filter(row)));
    };
    const stored = () => (world.tables[table] ?? []).filter((row) => filters.every((filter) => filter(row)));
    const builder: any = {
      where(criteria: any, value?: unknown) {
        const entries = typeof criteria === 'string' ? [[criteria, value]] : Object.entries(criteria);
        filters.push((row) => entries.every(([key, expected]) => row[column(key as string)] === expected));
        return builder;
      },
      whereIn(key: string, values: unknown[]) {
        filters.push((row) => values.includes(row[column(key)]));
        return builder;
      },
      whereNot(key: string, value: unknown) {
        filters.push((row) => row[column(key)] !== value);
        return builder;
      },
      whereNull(key: string) {
        filters.push((row) => row[column(key)] == null);
        return builder;
      },
      join(other: string, left: string, right: string) {
        joins.push({ table: tableName(other), left, right });
        return builder;
      },
      select: () => builder,
      first: async () => rows()[0],
      pluck: async (key: string) => rows().map((row) => row[column(key)]),
      insert(value: any) {
        world.writes.push(`insert:${table}`);
        const inserted = (Array.isArray(value) ? value : [value])
          .map((row, index) => ({ user_id: `new-user-${index}`, ...row }));
        (world.tables[table] ??= []).push(...inserted);
        return { returning: async () => inserted, then: (done: any) => done(inserted) };
      },
      async update(patch: any) {
        world.writes.push(`update:${table}`);
        stored().forEach((row) => Object.assign(row, patch));
      },
      async del() {
        world.writes.push(`delete:${table}`);
        const doomed = new Set(stored());
        world.tables[table] = (world.tables[table] ?? []).filter((row) => !doomed.has(row));
      },
      then: (done: any, failed: any) => Promise.resolve(rows()).then(done, failed),
    };
    return builder;
  }

  const trx: any = (table: string) => query(table);
  trx.isTransaction = true;
  const withAuth = (fn: (...args: any[]) => any) => (...args: any[]) =>
    fn(world.actor, { tenant: 'tenant-1' }, ...args);
  return { world, trx, withAuth };
});

const mocks = vi.hoisted(() => ({
  publish: vi.fn(async (..._args: any[]) => undefined),
  admitSeat: vi.fn(async (..._args: any[]) => ({ ok: true })),
  emailLookup: vi.fn(),
  revalidatePath: vi.fn(),
  preferences: vi.fn(async (..._args: any[]) => undefined),
  userUpdate: vi.fn(async (..._args: any[]) => undefined),
  floor: vi.fn(async (..._args: any[]): Promise<any> => ({ ok: true })),
}));

vi.mock('@alga-psa/core', () => ({ isEnterprise: false }));
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));
vi.mock('@alga-psa/core/encryption', () => ({ hashPassword: vi.fn(async () => 'hash') }));
vi.mock('@alga-psa/core/logger', () => ({
  default: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: state.withAuth,
  withOptionalAuth: (fn: unknown) => fn,
  getCurrentUser: vi.fn(),
}));
// The auth role actions import their wrappers by relative path.
vi.mock('../../../../auth/src/lib/withAuth', () => ({ withAuth: state.withAuth }));
vi.mock('../../../../auth/src/lib/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('../../../../auth/src/lib/permissionCapabilities', () => ({
  filterPermissionsByServedCapabilities: async (_tenant: string, rows: unknown[]) => rows,
  filterRolesByServedCapabilities: async (_tenant: string, rows: unknown[]) => rows,
  omitManagedRoles: (rows: unknown[]) => rows,
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: state.trx }),
  withTransaction: async (_db: unknown, callback: (trx: unknown) => unknown) => callback(state.trx),
  withAdminTransaction: vi.fn(),
  tenantDb: (conn: any) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
    tenantJoin: (builder: any, table: string, left: string, right: string) => builder.join(table, left, right),
  }),
  lockClientPortalMutations: vi.fn(async () => undefined),
  assertClientPortalContactAvailable: vi.fn(async () => undefined),
  assertUserRoleFloor: (...args: any[]) => mocks.floor(...args),
  isUserRoleFloorRejected: (result: any) => result?.ok === false,
  isUserRoleFloorError: () => false,
  assertSeatTechnicianWrite: vi.fn(async () => undefined),
  isSeatTechnicianGuardError: () => false,
  addUserRoles: async () => { state.world.writes.push('insert:user_roles'); },
  setUserRoles: async () => { state.world.writes.push('replace:user_roles'); },
  recordTicketAssigneeChange: vi.fn(),
}));
vi.mock('@alga-psa/db/admin', () => ({
  getAdminConnection: async () => {
    mocks.emailLookup();
    return state.trx;
  },
}));
vi.mock('@alga-psa/db/models/user', () => ({
  default: {
    update: (...args: any[]) => mocks.userUpdate(...args),
    getUserRoles: async (_trx: unknown, userId: string) => state.world.tables.user_roles
      .filter((row) => row.user_id === userId)
      .map((row) => state.world.tables.roles.find((role) => role.role_id === row.role_id)),
    getUserRolesWithPermissions: async (_trx: unknown, userId: string) => {
      const { user_roles, roles, role_permissions, permissions } = state.world.tables;
      const roleIds = user_roles.filter((row) => row.user_id === userId).map((row) => row.role_id);
      return roles.filter((role) => roleIds.includes(role.role_id)).map((role) => ({
        ...role,
        permissions: permissions.filter((permission) => role_permissions.some((grant) =>
          grant.role_id === role.role_id && grant.permission_id === permission.permission_id)),
      }));
    },
    isInReportsToChain: vi.fn(async () => false),
  },
}));
vi.mock('@alga-psa/db/models/userPreferences', () => ({ default: { upsert: mocks.preferences } }));
vi.mock('../../lib/internalUserLicenseGuard', () => ({
  admitInternalUserSeat: mocks.admitSeat,
  assertInternalUserSeatsWithinLimit: vi.fn(async () => undefined),
  isInternalUserLicenseLimitRejected: () => false,
  lockInternalUserSeats: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishNonCatalogWorkflowEvent: mocks.publish,
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/user-composition/lib/permissions', () => ({
  hasPermission: vi.fn(async () => true),
  throwPermissionError: (what: string) => { throw new Error(`Permission denied: ${what}`); },
}));
vi.mock('../../../../user-composition/src/lib/permissions', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }));

import { addUser, updateUser, updateUserRoles } from './userActions';
import {
  getInspectableRoles,
  getUserRoles as getAuthUserRoles,
  getUserRolesBatch,
} from '../../../../auth/src/actions/policyActions';
import { getUserRoles as getCompositionUserRoles } from '../../../../user-composition/src/actions/userQueryActions';

const KEY = {
  portalRolesOnly: 'msp/settings:errors.security.permissions.portalRolesOnly',
  portalUsersOnly: 'msp/settings:errors.security.permissions.portalUsersOnly',
  portalAdminRequired: 'msp/settings:errors.security.permissions.portalAdminRequired',
  otherClientUsers: 'msp/settings:errors.security.permissions.otherClientUsers',
  changePermission: 'msp/settings:errors.roles.changePermission',
};
const INVALID_SELECTION = 'One of the selected users or roles is invalid or no longer exists. Please refresh and try again.';

const portalAdmin = { user_id: 'portal-admin', user_type: 'client', contact_id: 'contact-admin', tenant: 'tenant-1' };
const portalMember = { user_id: 'portal-member', user_type: 'client', contact_id: 'contact-member', tenant: 'tenant-1' };
const mspAdmin = { user_id: 'msp-admin', user_type: 'internal', tenant: 'tenant-1' };

function seed(): Record<string, Row[]> {
  const user = (actor: Row) => ({ ...actor, email: `${actor.user_id}@example.test`, is_inactive: false });
  return {
    users: [
      user(portalAdmin),
      user(portalMember),
      user(mspAdmin),
      user({ user_id: 'other-user', user_type: 'client', contact_id: 'contact-other', tenant: 'tenant-1' }),
    ],
    contacts: [
      { contact_name_id: 'contact-admin', client_id: 'company-a', is_client_admin: true },
      { contact_name_id: 'contact-member', client_id: 'company-a', is_client_admin: false },
      { contact_name_id: 'contact-new', client_id: 'company-a', is_client_admin: false },
      { contact_name_id: 'contact-other', client_id: 'company-b', is_client_admin: false },
      { contact_name_id: 'contact-free', client_id: 'company-b', is_client_admin: false },
    ],
    roles: [
      { role_id: 'client-admin', role_name: 'Admin', client: true, msp: false },
      { role_id: 'client-user', role_name: 'User', client: true, msp: false },
      { role_id: 'client-elevated', role_name: 'Elevated', client: true, msp: false },
      { role_id: 'msp-role', role_name: 'Admin', client: false, msp: true },
    ],
    user_roles: [
      { user_id: 'portal-admin', role_id: 'client-admin' },
      { user_id: 'portal-member', role_id: 'client-user' },
      { user_id: 'msp-admin', role_id: 'msp-role' },
      { user_id: 'other-user', role_id: 'client-user' },
    ],
    role_permissions: [
      { role_id: 'client-admin', permission_id: 'user-create' },
      { role_id: 'client-admin', permission_id: 'user-read' },
      { role_id: 'client-user', permission_id: 'user-read' },
      { role_id: 'client-elevated', permission_id: 'not-held' },
      { role_id: 'msp-role', permission_id: 'msp-user-update' },
    ],
    permissions: [{ permission_id: 'msp-user-update', resource: 'user', action: 'update', msp: true }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.floor.mockImplementation(async (_trx: unknown, _tenant: string, change: { roleIds?: string[] }) =>
    change.roleIds?.length === 0
      ? { ok: false, violation: 'last_role', message: 'A user must keep at least one role.' }
      : { ok: true });
  mocks.userUpdate.mockImplementation(async (_trx: unknown, userId: string, patch: Row) => {
    Object.assign(state.world.tables.users.find((row) => row.user_id === userId)!, patch);
  });
  state.world.actor = portalAdmin;
  state.world.tables = seed();
  state.world.writes = [];
});

function expectNoEffects() {
  expect(state.world.writes).toEqual([]);
  expect(mocks.preferences).not.toHaveBeenCalled();
  expect(mocks.publish).not.toHaveBeenCalled();
  expect(mocks.revalidatePath).not.toHaveBeenCalled();
}

const newUser = (overrides: Row = {}) => ({
  firstName: 'New',
  lastName: 'Person',
  email: 'new@example.test',
  password: 'password123',
  roleId: 'client-user',
  userType: 'client' as const,
  contactId: 'contact-new',
  ...overrides,
});

describe('addUser caller checks', () => {
  const refusals: Array<[string, Row, string]> = [
    ['user type', { userType: 'internal', roleId: 'msp-role', contactId: undefined }, KEY.portalRolesOnly],
    ['default user type with an MSP role', { userType: undefined, roleId: 'msp-role', contactId: undefined }, KEY.portalRolesOnly],
    ['default user type with a portal role', { userType: undefined }, KEY.portalUsersOnly],
    ['contact company', { contactId: 'contact-free' }, KEY.otherClientUsers],
    ['missing contact', { contactId: undefined }, KEY.otherClientUsers],
    ['an unknown contact', { contactId: 'contact-missing' }, KEY.otherClientUsers],
    ['role permissions', { roleId: 'client-elevated' }, KEY.changePermission],
    ['reporting line', { reportsTo: 'msp-admin' }, KEY.portalUsersOnly],
  ];

  it.each(refusals)('checks a portal admin request: %s', async (_label, overrides, messageKey) => {
    const result = await addUser(newUser(overrides) as any);

    expect(result).toMatchObject({ success: false, code: 'PERMISSION_DENIED', messageKey });
    expect(mocks.emailLookup).not.toHaveBeenCalled();
    expect(mocks.admitSeat).not.toHaveBeenCalled();
    expectNoEffects();
  });

  it('checks the caller is a client admin', async () => {
    state.world.actor = portalMember;

    const result = await addUser(newUser());

    expect(result).toMatchObject({ success: false, code: 'PERMISSION_DENIED', messageKey: KEY.portalAdminRequired });
    expect(mocks.emailLookup).not.toHaveBeenCalled();
    expect(mocks.admitSeat).not.toHaveBeenCalled();
    expectNoEffects();
  });

  it('lets a portal admin add a client user to their own company', async () => {
    const result = await addUser(newUser());

    expect(result.success).toBe(true);
    expect(state.world.writes).toEqual(['insert:users', 'insert:user_roles']);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['internal', { userType: 'internal', roleId: 'msp-role', contactId: undefined, reportsTo: 'msp-admin' }],
    ['client', { contactId: 'contact-free' }],
  ])('lets MSP staff add an %s user', async (_label, overrides) => {
    state.world.actor = mspAdmin;

    const result = await addUser(newUser(overrides) as any);

    expect(result.success).toBe(true);
    expect(state.world.writes).toEqual(['insert:users', 'insert:user_roles']);
  });
});

describe('updateUserRoles caller checks', () => {
  const denied = (messageKey: string) => expect.objectContaining({ success: false, messageKey });

  const refusals: Array<[string, string, string[], unknown]> = [
    ['target company', 'other-user', ['client-user'], denied(KEY.otherClientUsers)],
    ['target type', 'msp-admin', ['client-user'], denied(KEY.portalUsersOnly)],
    ['role type', 'portal-member', ['msp-role'], denied(KEY.portalRolesOnly)],
    ['each role in a set', 'portal-member', ['client-user', 'msp-role'], denied(KEY.portalRolesOnly)],
    ['role permissions', 'portal-member', ['client-elevated'], denied(KEY.changePermission)],
    ['empty role set', 'other-user', [], denied(KEY.otherClientUsers)],
    ['unknown role', 'portal-member', ['client-user', 'role-missing'],
      { success: false, error: INVALID_SELECTION }],
  ];

  it.each(refusals)('checks a portal admin request: %s', async (_label, userId, roleIds, expected) => {
    await expect(updateUserRoles(userId, roleIds)).resolves.toEqual(expected);

    expectNoEffects();
  });

  it('checks the caller is a client admin', async () => {
    state.world.actor = portalMember;

    await expect(updateUserRoles('portal-admin', ['client-user']))
      .resolves.toEqual(denied(KEY.portalAdminRequired));

    expectNoEffects();
  });

  it('lets a portal admin set client roles on a user of their own company', async () => {
    await expect(updateUserRoles('portal-member', ['client-user', 'client-admin', 'client-user']))
      .resolves.toBeUndefined();

    expect(state.world.writes).toEqual(['replace:user_roles']);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
  });

  it('leaves MSP role updates as they were', async () => {
    state.world.actor = mspAdmin;

    await expect(updateUserRoles('other-user', ['client-elevated'])).resolves.toBeUndefined();
    expect(state.world.writes).toEqual(['replace:user_roles']);

    state.world.writes = [];
    await expect(updateUserRoles('other-user', [])).resolves.toMatchObject({
      success: false,
      messageKey: 'msp/settings:errors.roles.lastRole',
    });
    expect(state.world.writes).toEqual([]);
  });
});

describe('updateUser contact link', () => {
  const contactOf = (userId: string) => state.world.tables.users.find((row) => row.user_id === userId)!.contact_id;

  it.each([
    ['a portal user editing themselves', portalMember, 'portal-member', 'contact-member'],
    ['a portal admin editing a user of their company', portalAdmin, 'portal-member', 'contact-member'],
  ])('leaves the link unchanged for %s', async (_label, actor, userId, contactId) => {
    state.world.actor = actor;

    const result = await updateUser(userId, { first_name: 'Renamed', contact_id: 'contact-free' });

    expect(result.success).toBe(true);
    expect(mocks.userUpdate).toHaveBeenCalledWith(expect.anything(), userId, { first_name: 'Renamed' });
    expect(contactOf(userId)).toBe(contactId);
  });

  it('lets MSP staff change the link', async () => {
    state.world.actor = mspAdmin;

    await updateUser('portal-member', { contact_id: 'contact-new' });

    expect(contactOf('portal-member')).toBe('contact-new');
  });
});

describe('role reads', () => {
  const ids = (roles: Row[]) => roles.map((role) => role.role_id);

  it.each([
    ['auth', getAuthUserRoles],
    ['user composition', getCompositionUserRoles],
  ])('scopes role reads to the caller (%s)', async (_label, getUserRoles) => {
    state.world.actor = portalMember;

    await expect(getUserRoles('msp-admin')).resolves.toEqual([]);
    expect(ids(await getUserRoles('portal-member'))).toEqual(['client-user']);

    state.world.actor = mspAdmin;
    expect(ids(await getUserRoles('portal-member'))).toEqual(['client-user']);
  });

  it('scopes batched role reads to the caller', async () => {
    state.world.actor = portalMember;

    const roles = await getUserRolesBatch(['msp-admin', 'portal-member']);

    expect(roles['msp-admin']).toEqual([]);
    expect(ids(roles['portal-member'])).toEqual(['client-user']);

    state.world.actor = mspAdmin;
    expect(ids((await getUserRolesBatch(['msp-admin']))['msp-admin'])).toEqual(['msp-role']);
  });

  it('scopes the full role list to the caller', async () => {
    state.world.actor = portalMember;
    await expect(getInspectableRoles()).resolves.toEqual([]);

    state.world.actor = mspAdmin;
    expect(await getInspectableRoles()).toHaveLength(4);
  });
});
