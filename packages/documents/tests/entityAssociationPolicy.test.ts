import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ allowed: false, found: true, targetAllowed: true }));
const targetCheck = vi.hoisted(() => vi.fn(async () => state.targetAllowed));
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => state.allowed }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: () => ({ where: () => ({ first: async () => state.found ? { id: 'target', project_id: 'project' } : undefined }) }),
    tenantJoin: () => undefined,
  }),
}));
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({ authorizeTicketRecordAccess: async () => undefined }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', () => ({ createProjectReadAuthorizer: async () => async () => true }));

vi.mock('@shared/lib/documentAssociationTargetAuthorization', () => ({ assertAuthorizedAssociationTarget: targetCheck }));

import { assertEntityAssociationAllowed, ASSOCIATION_POLICY, type AssociationEntityType } from '../src/lib/entityAssociationPolicy';

const trx = {} as never;
const user = { user_id: 'user-1' } as never;

describe('entity association policy', () => {
  beforeEach(() => {
    state.allowed = false;
    state.found = true;
    state.targetAllowed = true;
    targetCheck.mockClear();
  });

  it.each(Object.keys(ASSOCIATION_POLICY) as AssociationEntityType[])(
    'denies %s when its entity mutation permission is missing', async (entityType) => {
      await expect(assertEntityAssociationAllowed(trx, 'tenant-1', user, entityType, 'target'))
        .rejects.toMatchObject({ permissionError: 'Permission denied: Cannot associate documents' });
      expect(targetCheck).not.toHaveBeenCalled();
    },
  );

  it.each(Object.keys(ASSOCIATION_POLICY) as AssociationEntityType[])(
    'denies %s when the shared target check refuses it', async (entityType) => {
      state.allowed = true;
      state.targetAllowed = false;
      await expect(assertEntityAssociationAllowed(trx, 'tenant-1', user, entityType, 'target'))
        .rejects.toMatchObject({ permissionError: 'Permission denied: Cannot associate documents' });
      expect(targetCheck).toHaveBeenCalledWith(trx, 'tenant-1', user, entityType, 'target', 'update');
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
});
