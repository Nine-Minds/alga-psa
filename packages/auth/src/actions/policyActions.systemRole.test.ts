import { beforeEach, describe, expect, it, vi } from 'vitest';

// alga-2026-0003730: the last-MSP-admin floor identifies the built-in MSP Admin by
// `roles.system_role_key`. These pin the role write paths that must keep a look-alike from being
// created and the real one from being renamed, deleted or re-keyed.

const inserted: Record<string, unknown>[] = [];
const updated: Record<string, unknown>[] = [];
let roleRow: Record<string, unknown> | undefined;
let duplicateRow: Record<string, unknown> | undefined;

function fakeDb() {
  return (table: string) => {
    let isDuplicateLookup = false;
    const chain: any = {
      where: () => chain,
      whereNot: () => { isDuplicateLookup = true; return chain; },
      whereRaw: () => { isDuplicateLookup = true; return chain; },
      andWhere: () => chain,
      whereNull: () => chain,
      select: async () => [],
      first: async () => (table === 'roles' ? (isDuplicateLookup ? duplicateRow : roleRow) : undefined),
      insert: (values: Record<string, unknown>) => ({
        returning: async () => { inserted.push(values); return [{ role_id: 'new-role', ...values }]; },
      }),
      update: (values: Record<string, unknown>) => ({
        returning: async () => { updated.push(values); return [{ ...roleRow, ...values }]; },
      }),
      del: async () => 1,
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

import { createRole, deleteRole, updateRole } from './policyActions';

const SYSTEM_ADMIN = { role_id: 'admin', role_name: 'Admin', msp: true, client: false, system_role_key: 'msp_admin' };
const CUSTOM = { role_id: 'custom', role_name: 'Helpers', msp: true, client: false, system_role_key: null };

describe('createRole', () => {
  beforeEach(() => {
    inserted.length = 0;
    duplicateRow = undefined;
  });

  it('rejects an empty or whitespace-only name', async () => {
    await expect(createRole('   ', 'd')).resolves.toMatchObject({ messageKey: 'msp/settings:errors.roles.nameRequired' });
    expect(inserted).toEqual([]);
  });

  it('rejects the reserved built-in "Admin" name in any casing, and writes nothing', async () => {
    for (const name of ['Admin', ' admin ', 'ADMIN']) {
      await expect(createRole(name, 'd')).resolves.toMatchObject({ messageKey: 'msp/settings:errors.roles.builtInReserved' });
    }
    expect(inserted).toEqual([]);
  });

  it('rejects a duplicate name within the portal', async () => {
    duplicateRow = { role_id: 'x', role_name: 'Helpers' };
    await expect(createRole('helpers', 'd')).resolves.toMatchObject({
      messageKey: 'msp/settings:errors.roles.duplicateName',
      messageParams: { name: 'helpers' },
    });
    expect(inserted).toEqual([]);
  });

  it('trims the name and never writes system_role_key', async () => {
    await createRole('  Helpers ', 'd', true, false, ...([{ system_role_key: 'msp_admin' }] as any));
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ role_name: 'Helpers', tenant: 'tenant-1' });
    expect(inserted[0]).not.toHaveProperty('system_role_key');
  });
});

describe('system role protection', () => {
  beforeEach(() => {
    updated.length = 0;
    duplicateRow = undefined;
    deleteEntityWithValidationMock.mockClear();
  });

  it('refuses to rename the system role', async () => {
    roleRow = SYSTEM_ADMIN;
    await expect(updateRole('admin', { role_name: 'Owners' })).resolves.toMatchObject({
      messageKey: 'msp/settings:errors.roles.builtInRename',
    });
    expect(updated).toEqual([]);
  });

  it.each(['Dispatcher', 'Manager', 'Agent', 'agent', ' AGENT '])(
    'refuses to rename a custom role to reserved name %s even when no role uses it',
    async (name) => {
      roleRow = CUSTOM;
      duplicateRow = undefined;
      await expect(updateRole('custom', { role_name: name })).resolves.toMatchObject({
        messageKey: 'msp/settings:errors.roles.builtInReserved',
      });
      expect(updated).toEqual([]);
    }
  );

  it('never writes system_role_key through updateRole', async () => {
    roleRow = CUSTOM;
    await updateRole('custom', { role_name: 'Helpers 2', description: 'x', system_role_key: 'msp_admin' } as any);
    expect(updated).toHaveLength(1);
    expect(updated[0]).not.toHaveProperty('system_role_key');
  });

  it('refuses to delete the system role, even if it was renamed', async () => {
    roleRow = { ...SYSTEM_ADMIN, role_name: 'Owners' };
    await expect(deleteRole('admin')).resolves.toMatchObject({ success: false, code: 'PERMISSION_DENIED' });
    expect(deleteEntityWithValidationMock).not.toHaveBeenCalled();
  });
});
