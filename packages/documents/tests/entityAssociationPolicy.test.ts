import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ allowed: false, found: true }));
vi.mock('@alga-psa/auth', () => ({ hasPermission: async () => state.allowed }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: () => ({ where: () => ({ first: async () => state.found ? { id: 'target' } : undefined }) }) }),
}));
vi.mock('@alga-psa/tickets/lib/ticketRecordAuthorization', () => ({ authorizeTicketRecordAccess: async () => undefined }));
vi.mock('@alga-psa/projects/lib/projectReadAuthorization', () => ({ createProjectReadAuthorizer: async () => async () => true }));

import { assertEntityAssociationAllowed, ASSOCIATION_POLICY, type AssociationEntityType } from '../src/lib/entityAssociationPolicy';

const trx = {} as never;
const user = { user_id: 'user-1' } as never;

describe('entity association policy', () => {
  beforeEach(() => {
    state.allowed = false;
    state.found = true;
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
});
