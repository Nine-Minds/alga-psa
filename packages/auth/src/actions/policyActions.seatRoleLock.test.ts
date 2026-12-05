import { beforeEach, describe, expect, it, vi } from 'vitest';

// The seat role's grants are seat admission's closed list. The role writers refuse to change its
// permissions, rename it or delete it; an ordinary role is unaffected.

const writes: string[] = [];
let roleRow: Record<string, unknown> | undefined;

function fakeDb() {
  return (table: string) => {
    const chain: any = {
      where: () => chain,
      whereNot: () => chain,
      whereRaw: () => chain,
      andWhere: () => chain,
      first: async () => (table === 'roles' ? roleRow : table === 'permissions' ? { permission_id: 'p1' } : undefined),
      insert: () => { writes.push(`insert:${table}`); return { onConflict: () => ({ ignore: async () => undefined }), returning: async () => [roleRow] }; },
      update: () => { writes.push(`update:${table}`); return { returning: async () => [roleRow] }; },
      del: async () => { writes.push(`delete:${table}`); return 1; },
    };
    return chain;
  };
}

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: fakeDb() }),
  tenantDb: (conn: any) => ({ table: (table: string) => conn(table) }),
  withTransaction: async (db: any, fn: any) => fn(db),
  lockClientPortalMutations: async () => undefined,
  syncContactClientAdminFlagsForRole: async () => undefined,
  assertUserRoleFloor: async () => ({ ok: true }),
  isUserRoleFloorRejected: () => false,
  addUserRoles: async () => [],
  removeUserRoles: async () => 0,
  assertSeatTechnicianWrite: async () => undefined,
  isSeatTechnicianGuardError: () => false,
}));

const deleteEntityWithValidationMock = vi.fn(async () => ({ deleted: true, canDelete: true, dependencies: [], alternatives: [] }));
vi.mock('@alga-psa/core/server', () => ({
  deleteEntityWithValidation: (...args: any[]) => deleteEntityWithValidationMock(...(args as [])),
}), { virtual: true });

vi.mock('../lib/withAuth', () => ({
  withAuth:
    (fn: any) =>
    (...args: any[]) =>
      fn({ user_id: 'actor-1', tenant: 'tenant-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('../lib/rbac', () => ({ hasPermission: async () => true }));

import { assignPermissionToRole, deleteRole, removePermissionFromRole, updateRole } from './policyActions';

const SEAT_ROLE = { role_id: 'seat', role_name: 'Seat Technician', msp: true, client: false };
const ORDINARY_ROLE = { role_id: 'tech', role_name: 'Field Tech', msp: true, client: false };
const LOCKED = 'The Seat Technician role is managed by co-managed seats and cannot be changed.';

describe('the seat role is locked against role writers', () => {
  beforeEach(() => {
    writes.length = 0;
    deleteEntityWithValidationMock.mockClear();
  });

  it('refuses to add or remove a seat role permission', async () => {
    roleRow = SEAT_ROLE;
    await expect(assignPermissionToRole('seat', 'p1')).resolves.toMatchObject({ actionError: LOCKED });
    await expect(removePermissionFromRole('seat', 'p1')).resolves.toMatchObject({ actionError: LOCKED });
    expect(writes).toEqual([]);
  });

  it('refuses to rename, redescribe or delete the seat role', async () => {
    roleRow = SEAT_ROLE;
    await expect(updateRole('seat', { role_name: 'Anything', description: 'x' })).resolves.toMatchObject({ actionError: LOCKED });
    await expect(deleteRole('seat')).resolves.toMatchObject({ success: false, code: 'PERMISSION_DENIED', message: LOCKED });
    expect(deleteEntityWithValidationMock).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('leaves an ordinary role editable', async () => {
    roleRow = ORDINARY_ROLE;
    await expect(assignPermissionToRole('tech', 'p1')).resolves.toBeUndefined();
    await expect(removePermissionFromRole('tech', 'p1')).resolves.toBeUndefined();
    expect(writes).toEqual(['insert:role_permissions', 'delete:role_permissions']);
  });

  it('does not lock a client-portal role that happens to share the name', async () => {
    roleRow = { role_id: 'portal', role_name: 'Seat Technician', msp: false, client: true };
    await expect(assignPermissionToRole('portal', 'p1')).resolves.toBeUndefined();
  });
});
