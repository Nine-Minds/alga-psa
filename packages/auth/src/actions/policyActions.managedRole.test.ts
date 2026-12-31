import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagedRoleOwnershipError } from '@alga-psa/types';

// The role writers carry no role-specific check of their own: ownership is decided by the one guard on
// tenantDb's role-table writes (`managedRoleOwnership` in @alga-psa/db), keyed by `roles.managed_by`.
// These actions must surface that guard's refusal as the managed-role action error, answer a delete of a
// managed role before validating it, and leave a hand-made role that merely shares the seat role's name
// (no `managed_by`) editable.

const writes: string[] = [];
let roleRow: Record<string, unknown> | undefined;

/** Stands in for the guard: a write against a role, or grants of a role, whose `managed_by` is set is refused. */
const guard = (table: string, code: 'MANAGED_ROLE_DEFINITION' | 'MANAGED_ROLE_GRANTS') => {
  if (roleRow?.managed_by) throw new ManagedRoleOwnershipError(code, String(roleRow.managed_by), [String(roleRow.role_id)]);
  writes.push(table);
};

function fakeDb() {
  return (table: string) => {
    const code = table === 'roles' ? 'MANAGED_ROLE_DEFINITION' : 'MANAGED_ROLE_GRANTS';
    const chain: any = {
      where: () => chain,
      whereNot: () => chain,
      whereRaw: () => chain,
      andWhere: () => chain,
      first: async () => (table === 'roles' ? roleRow : table === 'permissions' ? { permission_id: 'p1' } : undefined),
      insert: () => ({
        onConflict: () => ({ ignore: async () => guard(`insert:${table}`, code) }),
        returning: async () => { guard(`insert:${table}`, code); return [roleRow]; },
      }),
      update: () => ({ returning: async () => { guard(`update:${table}`, code); return [roleRow]; } }),
      del: async () => { guard(`delete:${table}`, code); return 1; },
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

const MANAGED_SEAT_ROLE = { role_id: 'seat', role_name: 'Seat Technician', msp: true, client: false, managed_by: 'co-managed-seat' };
const HAND_MADE_LOOKALIKE = { role_id: 'lookalike', role_name: 'Seat Technician', msp: true, client: false, managed_by: null };
const MANAGED = 'msp/settings:errors.roles.managedRole';

describe('role writers defer to the managed-role ownership guard', () => {
  beforeEach(() => {
    writes.length = 0;
    deleteEntityWithValidationMock.mockClear();
  });

  it("reports the guard's refusal of a managed role's grants as the managed-role error", async () => {
    roleRow = MANAGED_SEAT_ROLE;
    await expect(assignPermissionToRole('seat', 'p1')).resolves.toMatchObject({
      actionError: new ManagedRoleOwnershipError('MANAGED_ROLE_GRANTS', 'co-managed-seat').message,
      messageKey: MANAGED,
    });
    await expect(removePermissionFromRole('seat', 'p1')).resolves.toMatchObject({ messageKey: MANAGED });
    expect(writes).toEqual([]);
  });

  it("reports the guard's refusal of a managed role's definition, and answers its delete without validating", async () => {
    roleRow = MANAGED_SEAT_ROLE;
    await expect(updateRole('seat', { description: 'x' })).resolves.toMatchObject({
      actionError: new ManagedRoleOwnershipError('MANAGED_ROLE_DEFINITION', 'co-managed-seat').message,
      messageKey: MANAGED,
    });
    await expect(deleteRole('seat')).resolves.toMatchObject({
      success: false,
      code: 'PERMISSION_DENIED',
      message: new ManagedRoleOwnershipError('MANAGED_ROLE_DEFINITION', 'co-managed-seat').message,
    });
    expect(deleteEntityWithValidationMock).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('leaves a hand-made role that shares the seat role name editable, grants and description alike', async () => {
    roleRow = HAND_MADE_LOOKALIKE;
    await expect(assignPermissionToRole('lookalike', 'p1')).resolves.toBeUndefined();
    await expect(removePermissionFromRole('lookalike', 'p1')).resolves.toBeUndefined();
    await expect(updateRole('lookalike', { description: 'ours' })).resolves.not.toHaveProperty('actionError');
    await deleteRole('lookalike');
    expect(deleteEntityWithValidationMock).toHaveBeenCalledTimes(1);
    expect(writes).toEqual(['insert:role_permissions', 'delete:role_permissions', 'update:roles']);
  });
});
