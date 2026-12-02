import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  allowed: false,
  found: true,
  permissions: [] as Array<{ resource: string; action: string }>,
  targets: [] as Array<{ tenant: string; table: string; column: string; id: string }>,
}));
vi.mock('@alga-psa/auth', () => ({
  hasPermission: async (_user: unknown, resource: string, action: string) => {
    state.permissions.push({ resource, action });
    return state.allowed;
  },
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: (_connection: unknown, tenant: string) => ({
    table: (table: string) => ({
      where: (column: string, id: string) => ({
        first: async () => {
          state.targets.push({ tenant, table, column, id });
          return state.found ? { id } : undefined;
        },
      }),
    }),
  }),
}));
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({ authorizeTicketRecordAccess: async () => undefined }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', () => ({ createProjectReadAuthorizer: async () => async () => true }));

import { assertEntityAssociationAllowed, ASSOCIATION_POLICY, type AssociationEntityType } from '../src/lib/entityAssociationPolicy';

const trx = {} as never;
const user = { user_id: 'user-1' } as never;

describe('entity association policy', () => {
  beforeEach(() => {
    state.allowed = false;
    state.found = true;
    state.permissions.length = 0;
    state.targets.length = 0;
  });

  it.each(Object.keys(ASSOCIATION_POLICY) as AssociationEntityType[])(
    'denies %s when its entity mutation permission is missing', async (entityType) => {
      await expect(assertEntityAssociationAllowed(trx, 'tenant-1', user, entityType, 'target'))
        .rejects.toMatchObject({ permissionError: 'Permission denied: Cannot associate documents' });
    },
  );

  it('denies a target absent from the authenticated tenant', async () => {
    state.allowed = true;
    state.found = false;
    await expect(assertEntityAssociationAllowed(trx, 'tenant-1', user, 'client', 'foreign-target'))
      .rejects.toMatchObject({ permissionError: 'Permission denied: Cannot associate documents' });
  });

  it('allows a target only after permission and tenant resolution succeed', async () => {
    state.allowed = true;
    await expect(assertEntityAssociationAllowed(trx, 'tenant-1', user, 'client', 'target')).resolves.toBeUndefined();
  });

  it('authorizes a contact group through contact update and a tenant-scoped group lookup', async () => {
    state.allowed = true;
    await expect(assertEntityAssociationAllowed(trx, 'tenant-1', user, 'contact_group', 'group-1'))
      .resolves.toBeUndefined();
    expect(state.permissions).toEqual([{ resource: 'contact', action: 'update' }]);
    expect(state.targets).toEqual([{ tenant: 'tenant-1', table: 'contact_groups', column: 'group_id', id: 'group-1' }]);
  });

  it('denies a contact group absent from the authenticated tenant', async () => {
    state.allowed = true;
    state.found = false;
    await expect(assertEntityAssociationAllowed(trx, 'tenant-1', user, 'contact_group', 'group-1'))
      .rejects.toMatchObject({ permissionError: 'Permission denied: Cannot associate documents' });
  });
});
