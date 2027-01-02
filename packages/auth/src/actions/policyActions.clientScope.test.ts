import { beforeEach, describe, expect, it, vi } from 'vitest';

// Regression tests mirroring roleActions.permission.test.ts, for the duplicate
// assignRoleToUser/removeRoleFromUser implementation exposed via @alga-psa/auth/actions
// (used by the MSP "Assign Roles to Users" screen, the contact portal tab, and the
// client portal). The authorization must be role-type-aware: MSP roles require
// `user:update`; pure client-portal roles may also be managed with `client:update`.

const hasPermissionMock = vi.fn();
const currentUserRef: { value: any } = { value: { user_id: 'portal-1', tenant: 'tenant-1', user_type: 'client', contact_id: 'c-1' } };
const createTenantKnexMock = vi.fn(async () => ({ knex: {} as any }));
const withTransactionMock = vi.fn();
const grantGateMock = vi.fn();

// The role floors have their own suite (packages/db userRoleFloor.test.ts);
// here they allow everything so the authorization decision stands alone.
const assertUserRoleFloorMock = vi.fn(async (..._args: any[]): Promise<any> => ({ ok: true }));

// contacts.is_client_admin is re-derived from the roles by this shared helper;
// its own decision table is covered in packages/db (clientPortalAdminFlag.test.ts).
const syncContactClientAdminFlagMock = vi.fn(async (..._args: any[]) => undefined);

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: () => createTenantKnexMock(),
  tenantDb: (conn: any) => ({ table: (table: string) => conn(table) }),
  withTransaction: (...args: any[]) => withTransactionMock(...args),
  assertUserRoleFloor: (...args: any[]) => assertUserRoleFloorMock(...args),
  isUserRoleFloorRejected: (result: any) => result?.ok === false,
  syncContactClientAdminFlag: (...args: any[]) => syncContactClientAdminFlagMock(...args),
  // Stand-ins for the shared role writes: the same statements against the
  // caller's transaction followed by the flag sync, so this suite keeps
  // asserting the writer's own sequence. The helpers themselves are covered by
  // packages/db/src/lib/userRoleWrites.test.ts.
  addUserRoles: async (trx: any, tenant: string, userId: string, roleIds: string[]) => {
    const rows = roleIds.map((role_id: string) => ({ tenant, user_id: userId, role_id }));
    const written = rows.length > 0 ? await trx('user_roles').insert(rows).returning('*') : [];
    await syncContactClientAdminFlagMock(trx, tenant, userId);
    return written;
  },
  removeUserRoles: async (trx: any, tenant: string, userId: string, roleIds: string[]) => {
    const deleted = await trx('user_roles').where({ user_id: userId }).whereIn('role_id', roleIds).del();
    await syncContactClientAdminFlagMock(trx, tenant, userId);
    return deleted;
  },
  // The seat-technician guard has its own suite; these tests pin the writer's own behaviour.
  assertSeatTechnicianWrite: async () => undefined,
  isSeatTechnicianGuardError: () => false,
}));

// The MSP grant decision is exercised separately in policyActions.permission.test.ts
// and roleGrantAuthorization.test.ts. This suite exercises the client scope.
vi.mock('@alga-psa/authorization/roleGrantAuthorization', () => ({
  assertMspRoleGrantsWithinActorPermissions: (...args: unknown[]) => grantGateMock(...args),
}));

vi.mock('@alga-psa/core/server', () => ({
  deleteEntityWithValidation: vi.fn(),
}), { virtual: true });

vi.mock('../lib/withAuth', () => ({
  withAuth:
    (fn: any) =>
    (...args: any[]) =>
      fn(currentUserRef.value, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('../lib/rbac', () => ({
  hasPermission: (...args: any[]) => hasPermissionMock(...args),
}));


const MSP_ADMIN_ROLE = { role_id: 'role-admin', msp: true, client: false };
const INTERNAL_USER = { user_id: 'target-1', user_type: 'internal' };
function setPerms({ userUpdate = false, clientUpdate = false }: { userUpdate?: boolean; clientUpdate?: boolean }) {
  hasPermissionMock.mockImplementation(async (_user: any, resource: string, action: string) => {
    if (resource === 'user' && action === 'update') return userUpdate;
    if (resource === 'client' && action === 'update') return clientUpdate;
    return false;
  });
}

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
// Client-portal scope + getRoles gate (alga-2026-0003610 (mirrors packages/users roleActions.permission.test.ts))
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

describe('policyActions client-portal scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    grantGateMock.mockResolvedValue(undefined);
    currentUserRef.value = { user_id: 'portal-1', tenant: 'tenant-1', user_type: 'client', contact_id: 'c-1' };
    setPerms({ userUpdate: false, clientUpdate: true });
  });

  it('refuses a non-admin portal user assigning the Client Admin role to themselves, inserting nothing', async () => {
    const insert = vi.fn();
    useTrx(fakeTrx(portalData({ actorIsAdmin: false, targetContactClient: 'client-A' }), { insert }));
    const { assignRoleToUser } = await import('./policyActions');
    const res: any = await assignRoleToUser('portal-1', 'role-client-admin');
    expect(res.permissionError).toMatch(/Client portal admin access is required/);
    expect(res.messageKey).toBe('msp/settings:errors.security.permissions.portalAdminRequired');
    expect(insert).not.toHaveBeenCalled();
  });

  it('refuses a client admin assigning a client role to a user of another company', async () => {
    const insert = vi.fn();
    useTrx(fakeTrx(portalData({ actorIsAdmin: true, targetContactClient: 'client-B' }), { insert }));
    const { assignRoleToUser } = await import('./policyActions');
    const res: any = await assignRoleToUser('portal-2', 'role-client-user');
    expect(res.messageKey).toBe('msp/settings:errors.security.permissions.otherClientUsers');
    expect(insert).not.toHaveBeenCalled();
  });

  it('allows a client admin to assign a client role to a same-company client user', async () => {
    const insert = vi.fn();
    useTrx(fakeTrx(portalData({ actorIsAdmin: true, targetContactClient: 'client-A' }), { insert }));
    const { assignRoleToUser } = await import('./policyActions');
    await expect(assignRoleToUser('portal-2', 'role-client-user')).resolves.toMatchObject({ role_id: 'role-client-user' });
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('refuses a role granting permissions the caller lacks (no privilege elevation)', async () => {
    const insert = vi.fn();
    const data = portalData({ actorIsAdmin: true, targetContactClient: 'client-A' });
    // Caller is an admin whose own role lacks 'p-admin-only'.
    data.user_roles = [{ user_id: 'portal-1', role_id: 'role-client-user' }];
    useTrx(fakeTrx(data, { insert }));
    const { assignRoleToUser } = await import('./policyActions');
    const res: any = await assignRoleToUser('portal-2', 'role-client-admin');
    expect(res.messageKey).toBe('msp/settings:errors.roles.changePermission');
    expect(insert).not.toHaveBeenCalled();
  });

  it('allows an MSP caller with user:update when the grant is allowed', async () => {
    currentUserRef.value = { user_id: 'actor-1', tenant: 'tenant-1', user_type: 'internal' };
    setPerms({ userUpdate: true });
    const insert = vi.fn();
    const trx = fakeTrx({ users: [INTERNAL_USER], roles: [MSP_ADMIN_ROLE], user_roles: [] }, { insert });
    useTrx(trx);
    const { assignRoleToUser } = await import('./policyActions');
    await expect(assignRoleToUser('target-1', 'role-admin')).resolves.toMatchObject({ role_id: 'role-admin' });
    expect(grantGateMock).toHaveBeenCalledWith('actor-1', 'tenant-1', trx, ['role-admin'], 'target-1');
    expect(insert).toHaveBeenCalledTimes(1);
  });

  it('removeRoleFromUser refuses a non-admin portal user, deleting nothing', async () => {
    const del = vi.fn();
    useTrx(fakeTrx(portalData({ actorIsAdmin: false, targetContactClient: 'client-A' }), { del }));
    const { removeRoleFromUser } = await import('./policyActions');
    const res: any = await removeRoleFromUser('portal-2', 'role-client-user');
    expect(res.messageKey).toBe('msp/settings:errors.security.permissions.portalAdminRequired');
    expect(del).not.toHaveBeenCalled();
  });

  it('removeRoleFromUser refuses a client admin acting on another company', async () => {
    const del = vi.fn();
    useTrx(fakeTrx(portalData({ actorIsAdmin: true, targetContactClient: 'client-B' }), { del }));
    const { removeRoleFromUser } = await import('./policyActions');
    const res: any = await removeRoleFromUser('portal-2', 'role-client-user');
    expect(res.messageKey).toBe('msp/settings:errors.security.permissions.otherClientUsers');
    expect(del).not.toHaveBeenCalled();
  });

  it('removeRoleFromUser allows a client admin on a same-company user', async () => {
    const del = vi.fn();
    useTrx(fakeTrx(portalData({ actorIsAdmin: true, targetContactClient: 'client-A' }), { del }));
    const { removeRoleFromUser } = await import('./policyActions');
    await expect(removeRoleFromUser('portal-2', 'role-client-user')).resolves.toBeUndefined();
    expect(del).toHaveBeenCalledTimes(1);
  });
});

describe('policyActions getRoles gate', () => {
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
    const { getRoles } = await import('./policyActions');
    expect((await getRoles() as any[]).map((r) => r.role_id)).toEqual(['m', 'c', 'both']);
  });

  it('returns only client-only roles to a portal caller who holds user:read (Admin/Finance shape)', async () => {
    currentUserRef.value = { user_id: 'p', tenant: 'tenant-1', user_type: 'client' };
    setRead(true, false);
    const { getRoles } = await import('./policyActions');
    expect((await getRoles() as any[]).map((r) => r.role_id)).toEqual(['c']);
  });

  it('returns only client-only roles to a portal admin without user:read', async () => {
    currentUserRef.value = { user_id: 'p', tenant: 'tenant-1', user_type: 'client' };
    setRead(false, true);
    const { getRoles } = await import('./policyActions');
    expect((await getRoles() as any[]).map((r) => r.role_id)).toEqual(['c']);
  });

  it('returns an empty list to a caller with neither permission', async () => {
    currentUserRef.value = { user_id: 'p', tenant: 'tenant-1', user_type: 'client' };
    setRead(false, false);
    const { getRoles } = await import('./policyActions');
    expect(await getRoles()).toEqual([]);
  });
});
