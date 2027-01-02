// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  user: { user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' },
  trx: { name: 'material-transaction' },
  authorizeMaterialParent: vi.fn(),
  hasMspMaterialPermission: vi.fn(),
  listMaterials: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: unknown[]) => action(fixture.user, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async () => false),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: { name: 'root' } }),
  withTransaction: async (_db: unknown, work: (trx: unknown) => unknown) => work(fixture.trx),
}));
vi.mock('@alga-psa/inventory/lib', () => ({
  addMaterial: vi.fn(),
  deleteMaterial: vi.fn(),
  authorizeMaterialParentById: vi.fn(),
  authorizeMaterialParent: fixture.authorizeMaterialParent,
  hasMspMaterialPermission: fixture.hasMspMaterialPermission,
  listMaterials: fixture.listMaterials,
}));
vi.mock('@alga-psa/inventory/lib/consume', () => ({
  InsufficientStockError: class InsufficientStockError extends Error {},
  insufficientStockMessageFrom: (err: Error) => err.message,
  stockConflictResultFrom: () => null,
}));

import { listProjectMaterials, listTicketMaterials } from './materialActions';

describe.each([
  ['ticket', listTicketMaterials],
  ['project', listProjectMaterials],
] as const)('billing %s materials list', (kind, list) => {
  beforeEach(() => {
    vi.resetAllMocks();
    fixture.hasMspMaterialPermission.mockResolvedValue(true);
  });

  it('runs the parent decision and list in the same transaction', async () => {
    const materials = [{ asset_ownership: 'client' }];
    fixture.listMaterials.mockResolvedValue(materials);
    await expect(list('parent')).resolves.toEqual(materials);
    expect(fixture.hasMspMaterialPermission).toHaveBeenCalledWith(fixture.user, 'tenant-1', 'billing', 'read');
    expect(fixture.authorizeMaterialParent).toHaveBeenCalledWith(fixture.trx, 'tenant-1', fixture.user, kind, 'parent', 'read');
    expect(fixture.listMaterials).toHaveBeenCalledWith(fixture.trx, 'tenant-1', kind, 'parent', fixture.user);
  });

  it('does not read the materials when authorization rejects the parent', async () => {
    fixture.authorizeMaterialParent.mockRejectedValue(new Error('Permission denied: Cannot access parent'));
    await expect(list('parent')).resolves.toMatchObject({ permissionError: expect.any(String) });
    expect(fixture.listMaterials).not.toHaveBeenCalled();
  });

  it('checks the MSP billing permission before the record decision', async () => {
    fixture.hasMspMaterialPermission.mockResolvedValue(false);
    await expect(list('parent')).resolves.toMatchObject({ permissionError: expect.stringContaining('billing read') });
    expect(fixture.authorizeMaterialParent).not.toHaveBeenCalled();
    expect(fixture.listMaterials).not.toHaveBeenCalled();
  });
});
