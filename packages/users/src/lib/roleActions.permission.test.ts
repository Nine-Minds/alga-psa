import { beforeEach, describe, expect, it, vi } from 'vitest';

// Regression tests for the role-assignment authorization fix.
//
// Background: assignRoleToUser/removeRoleFromUser previously had NO permission
// check, so a user without `user:update` (e.g. the Finance role) could assign
// themselves an MSP role such as Admin (privilege escalation). The fix is
// role-type-aware: assigning/removing an MSP role requires `user:update`, while
// a pure client-portal role may also be managed with `client:update`.

const hasPermissionMock = vi.fn();
const currentUserRef: { value: any } = { value: { user_id: 'actor-1', tenant: 'tenant-1', user_type: 'internal' } };
const createTenantKnexMock = vi.fn(async () => ({ knex: {} as any }));
const withTransactionMock = vi.fn();
const grantGateMock = vi.fn();
// The role floors have their own suite (packages/db userRoleFloor.test.ts);
// here they allow everything so the authorization decision stands alone.
const assertUserRoleFloorMock = vi.fn(async (..._args: any[]): Promise<any> => ({ ok: true }));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: () => createTenantKnexMock(),
  withTransaction: (...args: any[]) => withTransactionMock(...args),
  // The trx builders here supply their own `.where(...)`, so the tenant facade
  // just passes the table through to the mocked connection.
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
  }),
  assertUserRoleFloor: (...args: any[]) => assertUserRoleFloorMock(...args),
  isUserRoleFloorRejected: (result: any) => result?.ok === false,
  // Covered by packages/db clientPortalAdminFlag.test.ts and the policyActions wiring suite.
  syncContactClientAdminFlag: async () => undefined,
  // Stand-ins for the shared role writes, which carry that sync with the
  // statement (alga-2026-0003347); the helpers are covered by
  // packages/db/src/lib/userRoleWrites.test.ts.
  addUserRoles: async (trx: any, tenant: string, userId: string, roleIds: string[]) => {
    const rows = roleIds.map((role_id: string) => ({ tenant, user_id: userId, role_id }));
    if (rows.length > 0) await trx('user_roles').insert(rows);
    return rows;
  },
  removeUserRoles: async (trx: any, _tenant: string, userId: string, roleIds: string[]) =>
    await trx('user_roles').where({ user_id: userId }).whereIn('role_id', roleIds).del(),
  // The seat-technician guard has its own suite; these tests pin the writer's own behaviour.
  assertSeatTechnicianWrite: async () => undefined,
  isSeatTechnicianGuardError: () => false,
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: any) =>
    (...args: any[]) =>
      fn(currentUserRef.value, { tenant: 'tenant-1' }, ...args),
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));
vi.mock('@alga-psa/authorization/roleGrantAuthorization', () => ({
  assertMspRoleGrantsWithinActorPermissions: (...args: any[]) => grantGateMock(...args),
}));

function setPerms({ userCreate = false, userUpdate = false, clientUpdate = false }: { userCreate?: boolean; userUpdate?: boolean; clientUpdate?: boolean }) {
  hasPermissionMock.mockImplementation(async (_user: any, resource: string, action: string) => {
    if (resource === 'user' && action === 'create') return userCreate;
    if (resource === 'user' && action === 'update') return userUpdate;
    if (resource === 'client' && action === 'update') return clientUpdate;
    return false;
  });
}

const MSP_ADMIN_ROLE = { role_id: 'role-admin', msp: true, client: false };
const CLIENT_ROLE = { role_id: 'role-client', msp: false, client: true };
const INTERNAL_USER = { user_id: 'target-1', user_type: 'internal' };
const CLIENT_USER = { user_id: 'target-2', user_type: 'client' };

/** Build a trx() for assignRoleToUser: users.first(), roles.first(), user_roles.insert().returning() */
function buildAssignTrx(user: any, role: any, insertSpy: (...args: any[]) => any, assignments: string[] = []) {
  return (table: string) => {
    if (table === 'users') return { where: () => ({ first: async () => user }) };
    if (table === 'roles') return { where: () => ({ first: async () => role }) };
    if (table === 'user_roles') {
      return {
        insert: (...a: any[]) => {
          insertSpy(...a);
          assignments.push(role.role_id);
          return { returning: async () => [{ user_id: user?.user_id, role_id: role?.role_id, tenant: 'tenant-1' }] };
        },
      };
    }
    throw new Error(`Unexpected table: ${table}`);
  };
}

/** Build a trx() for removeRoleFromUser: roles.first(), user_roles.where().del() */
function buildRemoveTrx(role: any, delSpy: (...args: any[]) => any) {
  return (table: string) => {
    if (table === 'roles') return { where: () => ({ first: async () => role }) };
    if (table === 'user_roles') return { where: () => ({ del: delSpy, whereIn: () => ({ del: delSpy }) }) };
    throw new Error(`Unexpected table: ${table}`);
  };
}

describe('roleActions authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    grantGateMock.mockResolvedValue(undefined);
    currentUserRef.value = { user_id: 'actor-1', tenant: 'tenant-1', user_type: 'internal' };
  });

  describe('assignRoleToUser', () => {
    it('denies a Finance user (client:update but no user:update) from assigning an MSP role, without inserting', async () => {
      setPerms({ userUpdate: false, clientUpdate: true });
      const insertSpy = vi.fn();
      withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) =>
        cb(buildAssignTrx(INTERNAL_USER, MSP_ADMIN_ROLE, insertSpy))
      );

      const { assignRoleToUser } = await import('./roleActions');

      await expect(assignRoleToUser('target-1', 'role-admin')).resolves.toEqual({
        permissionError: 'Permission denied: You do not have permission to change user roles.',
        messageKey: 'msp/settings:errors.roles.changePermission',
      });
      expect(insertSpy).not.toHaveBeenCalled();
    });

    it('allows a user with user:update to assign an MSP role', async () => {
      setPerms({ userUpdate: true });
      const insertSpy = vi.fn();
      withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) =>
        cb(buildAssignTrx(INTERNAL_USER, MSP_ADMIN_ROLE, insertSpy))
      );

      const { assignRoleToUser } = await import('./roleActions');

      await expect(assignRoleToUser('target-1', 'role-admin')).resolves.toMatchObject({ role_id: 'role-admin' });
      expect(insertSpy).toHaveBeenCalledTimes(1);
    });

    it('Project Manager with user:create and user:update cannot grant Admin through Add Role', async () => {
      setPerms({ userCreate: true, userUpdate: true });
      const targetAssignments = ['existing-role'];
      grantGateMock.mockRejectedValue(new Error('Permission denied: Cannot assign an MSP role with permissions you do not hold'));
      const insertSpy = vi.fn();
      withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) =>
        cb(buildAssignTrx(INTERNAL_USER, MSP_ADMIN_ROLE, insertSpy, targetAssignments))
      );

      const { assignRoleToUser } = await import('./roleActions');
      await expect(assignRoleToUser('target-1', 'role-admin')).resolves.toMatchObject({ permissionError: expect.stringContaining('permissions you do not hold') });
      expect(insertSpy).not.toHaveBeenCalled();
      expect(targetAssignments).toEqual(['existing-role']);
    });

    it('allows client:update to assign a pure client-portal role', async () => {
      setPerms({ userUpdate: false, clientUpdate: true });
      const insertSpy = vi.fn();
      withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) =>
        cb(buildAssignTrx(CLIENT_USER, CLIENT_ROLE, insertSpy))
      );

      const { assignRoleToUser } = await import('./roleActions');

      await expect(assignRoleToUser('target-2', 'role-client')).resolves.toMatchObject({ role_id: 'role-client' });
      expect(insertSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('removeRoleFromUser', () => {
    it('denies a Finance user from removing an MSP role, without deleting', async () => {
      setPerms({ userUpdate: false, clientUpdate: true });
      const delSpy = vi.fn(async () => 1);
      withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) =>
        cb(buildRemoveTrx(MSP_ADMIN_ROLE, delSpy))
      );

      const { removeRoleFromUser } = await import('./roleActions');

      await expect(removeRoleFromUser('target-1', 'role-admin')).resolves.toEqual({
        permissionError: 'Permission denied: You do not have permission to change user roles.',
        messageKey: 'msp/settings:errors.roles.changePermission',
      });
      expect(delSpy).not.toHaveBeenCalled();
    });

    it('allows a user with user:update to remove a role', async () => {
      setPerms({ userUpdate: true });
      const delSpy = vi.fn(async () => 1);
      withTransactionMock.mockImplementation(async (_db: any, cb: (trx: any) => Promise<unknown>) =>
        cb(buildRemoveTrx(MSP_ADMIN_ROLE, delSpy))
      );

      const { removeRoleFromUser } = await import('./roleActions');

      await expect(removeRoleFromUser('target-1', 'role-admin')).resolves.toBeUndefined();
      expect(delSpy).toHaveBeenCalledTimes(1);
    });
  });
});

// ---- in-memory fake transaction (filters rows by where/whereIn) ----
type Row = Record<string, any>;
function fakeTable(rows: Row[], onInsert?: (r: any) => void, onDel?: () => void) {
  let current = rows;
  const q: any = {
    where: (cond: Row) => { current = current.filter((r) => Object.entries(cond).every(([k, v]) => r[k] === v)); return q; },
    whereIn: (col: string, vals: any[]) => { current = current.filter((r) => vals.includes(r[col])); return q; },
    whereNull: (col: string) => { current = current.filter((r) => r[col] == null); return q; },
    select: () => q,
    first: async () => current[0],
    then: (res: any, rej: any) => Promise.resolve(current).then(res, rej),
    insert: (r: any) => { onInsert?.(r); return { returning: async () => (Array.isArray(r) ? r : [r]) }; },
    del: async () => { onDel?.(); return 1; },
  };
  return q;
}
function fakeTrx(data: Record<string, Row[]>, spies: { insert?: (r: any) => void; del?: () => void } = {}) {
  return (table: string) => {
    if (!(table in data)) throw new Error(`Unexpected table: ${table}`);
    return fakeTable(data[table], table === 'user_roles' ? spies.insert : undefined, table === 'user_roles' ? spies.del : undefined);
  };
}
function useTrx(trx: any) {
  withTransactionMock.mockImplementation(async (_db: any, cb: (t: any) => Promise<unknown>) => cb(trx));
}

// ======================================================================
// Client-portal scope + getRoles gate (alga-2026-0003610)
// ======================================================================
const PORTAL_ADMIN_ROLE = { role_id: 'role-client-admin', role_name: 'Admin', msp: false, client: true };
const PORTAL_USER_ROLE = { role_id: 'role-client-user', role_name: 'User', msp: false, client: true };
const PERMS = [
  { tenant: 'tenant-1', role_id: 'role-client-admin', permission_id: 'p-read' },
  { tenant: 'tenant-1', role_id: 'role-client-admin', permission_id: 'p-update' },
  { tenant: 'tenant-1', role_id: 'role-client-admin', permission_id: 'p-admin-only' },
  { tenant: 'tenant-1', role_id: 'role-client-user', permission_id: 'p-read' },
  { tenant: 'tenant-1', role_id: 'role-client-user', permission_id: 'p-update' },
];
const PORTAL_ROLE_ROWS = (callerRole: string) => [{ user_id: 'portal-1', role_id: callerRole }];
function portalData(opts: { actorIsAdmin: boolean; targetContactClient: string }) {
  return {
    users: [
      { user_id: 'portal-1', user_type: 'client', contact_id: 'c-1' },
      { user_id: 'portal-2', user_type: 'client', contact_id: 'c-2' },
    ] as Row[],
    roles: [PORTAL_ADMIN_ROLE, PORTAL_USER_ROLE, MSP_ADMIN_ROLE] as Row[],
    contacts: [
      { contact_name_id: 'c-1', client_id: 'client-A', is_client_admin: opts.actorIsAdmin },
      { contact_name_id: 'c-2', client_id: opts.targetContactClient, is_client_admin: false },
    ] as Row[],
    user_roles: PORTAL_ROLE_ROWS(opts.actorIsAdmin ? 'role-client-admin' : 'role-client-user') as Row[],
    role_permissions: PERMS as Row[],
  };
}

describe('roleActions client-portal scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUserRef.value = { user_id: 'portal-1', tenant: 'tenant-1', user_type: 'client', contact_id: 'c-1' };
    setPerms({ userUpdate: false, clientUpdate: true });
  });

  it('refuses a non-admin portal user assigning the Client Admin role to themselves, inserting nothing', async () => {
    const insert = vi.fn();
    useTrx(fakeTrx(portalData({ actorIsAdmin: false, targetContactClient: 'client-A' }), { insert }));
    const { assignRoleToUser } = await import('./roleActions');
    const res: any = await assignRoleToUser('portal-1', 'role-client-admin');
    expect(res.permissionError).toMatch(/Client portal admin access is required/);
    expect(res.messageKey).toBe('msp/settings:errors.security.permissions.portalAdminRequired');
    expect(insert).not.toHaveBeenCalled();
  });

  it('refuses a client admin assigning a client role to a user of another company', async () => {
    const insert = vi.fn();
    useTrx(fakeTrx(portalData({ actorIsAdmin: true, targetContactClient: 'client-B' }), { insert }));
    const { assignRoleToUser } = await import('./roleActions');
    const res: any = await assignRoleToUser('portal-2', 'role-client-user');
    expect(res.messageKey).toBe('msp/settings:errors.security.permissions.otherClientUsers');
    expect(insert).not.toHaveBeenCalled();
  });

  it('allows a client admin to assign a client role to a same-company client user', async () => {
    const insert = vi.fn();
    useTrx(fakeTrx(portalData({ actorIsAdmin: true, targetContactClient: 'client-A' }), { insert }));
    const { assignRoleToUser } = await import('./roleActions');
    await expect(assignRoleToUser('portal-2', 'role-client-user')).resolves.toMatchObject({ role_id: 'role-client-user' });
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('refuses a role granting permissions the caller lacks (no privilege elevation)', async () => {
    const insert = vi.fn();
    const data = portalData({ actorIsAdmin: true, targetContactClient: 'client-A' });
    // Caller is an admin whose own role lacks 'p-admin-only'.
    data.user_roles = [{ user_id: 'portal-1', role_id: 'role-client-user' }];
    useTrx(fakeTrx(data, { insert }));
    const { assignRoleToUser } = await import('./roleActions');
    const res: any = await assignRoleToUser('portal-2', 'role-client-admin');
    expect(res.messageKey).toBe('msp/settings:errors.roles.changePermission');
    expect(insert).not.toHaveBeenCalled();
  });

  it('leaves an MSP caller with user:update unchanged', async () => {
    currentUserRef.value = { user_id: 'actor-1', tenant: 'tenant-1', user_type: 'internal' };
    setPerms({ userUpdate: true });
    const insert = vi.fn();
    useTrx(fakeTrx({ users: [INTERNAL_USER], roles: [MSP_ADMIN_ROLE], user_roles: [] }, { insert }));
    const { assignRoleToUser } = await import('./roleActions');
    await expect(assignRoleToUser('target-1', 'role-admin')).resolves.toMatchObject({ role_id: 'role-admin' });
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('removeRoleFromUser refuses a non-admin portal user, deleting nothing', async () => {
    const del = vi.fn();
    useTrx(fakeTrx(portalData({ actorIsAdmin: false, targetContactClient: 'client-A' }), { del }));
    const { removeRoleFromUser } = await import('./roleActions');
    const res: any = await removeRoleFromUser('portal-2', 'role-client-user');
    expect(res.messageKey).toBe('msp/settings:errors.security.permissions.portalAdminRequired');
    expect(del).not.toHaveBeenCalled();
  });

  it('removeRoleFromUser refuses a client admin acting on another company', async () => {
    const del = vi.fn();
    useTrx(fakeTrx(portalData({ actorIsAdmin: true, targetContactClient: 'client-B' }), { del }));
    const { removeRoleFromUser } = await import('./roleActions');
    const res: any = await removeRoleFromUser('portal-2', 'role-client-user');
    expect(res.messageKey).toBe('msp/settings:errors.security.permissions.otherClientUsers');
    expect(del).not.toHaveBeenCalled();
  });

  it('removeRoleFromUser allows a client admin on a same-company user', async () => {
    const del = vi.fn();
    useTrx(fakeTrx(portalData({ actorIsAdmin: true, targetContactClient: 'client-A' }), { del }));
    const { removeRoleFromUser } = await import('./roleActions');
    await expect(removeRoleFromUser('portal-2', 'role-client-user')).resolves.toBeUndefined();
    expect(del).toHaveBeenCalledTimes(1);
  });
});

describe('roleActions getRoles gate', () => {
  const ROLES = [
    { role_id: 'm', msp: true, client: false, managed_by: null },
    { role_id: 'c', msp: false, client: true, managed_by: null },
    { role_id: 'both', msp: true, client: true, managed_by: null },
    { role_id: 'managed', msp: false, client: true, managed_by: 'x' },
  ];
  function setRead(userRead: boolean, clientUpdate: boolean) {
    hasPermissionMock.mockImplementation(async (_u: any, r: string, a: string) =>
      (r === 'user' && a === 'read' && userRead) || (r === 'client' && a === 'update' && clientUpdate));
  }
  beforeEach(() => { vi.clearAllMocks(); useTrx(fakeTrx({ roles: ROLES })); });

  it('returns every ordinary role to a caller with user:read', async () => {
    currentUserRef.value = { user_id: 'a', tenant: 'tenant-1', user_type: 'internal' };
    setRead(true, false);
    const { getRoles } = await import('./roleActions');
    expect((await getRoles() as any[]).map((r) => r.role_id)).toEqual(['m', 'c', 'both']);
  });

  it('returns only client-only roles to a portal caller who holds user:read (Admin/Finance shape)', async () => {
    currentUserRef.value = { user_id: 'p', tenant: 'tenant-1', user_type: 'client' };
    setRead(true, false);
    const { getRoles } = await import('./roleActions');
    expect((await getRoles() as any[]).map((r) => r.role_id)).toEqual(['c']);
  });

  it('returns only client-only roles to a portal admin without user:read', async () => {
    currentUserRef.value = { user_id: 'p', tenant: 'tenant-1', user_type: 'client' };
    setRead(false, true);
    const { getRoles } = await import('./roleActions');
    expect((await getRoles() as any[]).map((r) => r.role_id)).toEqual(['c']);
  });

  it('returns an empty list to a caller with neither permission', async () => {
    currentUserRef.value = { user_id: 'p', tenant: 'tenant-1', user_type: 'client' };
    setRead(false, false);
    const { getRoles } = await import('./roleActions');
    expect(await getRoles()).toEqual([]);
  });
});
