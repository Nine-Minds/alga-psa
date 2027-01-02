import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  tenant: 'tenant-a',
  user: { user_id: 'user-a', user_type: 'internal', roles: [] },
  permissions: new Set<string>(),
  allowedProjects: new Set<string>(),
  db: {},
  trx: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) => fn(state.user, { tenant: state.tenant }, ...args),
}));
vi.mock('@alga-psa/authorization/rbac', () => ({
  hasPermission: async (_user: unknown, resource: string, action: string) =>
    state.permissions.has(`${resource}:${action}`),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: state.db }),
  tenantDb: (conn: any, tenant: string) => ({
    table: (name: string) => ({
      where: (filter: object) => conn(name).where({ tenant, ...filter }),
    }),
  }),
  withTransaction: async (_db: unknown, fn: any) => fn(state.trx),
}));
vi.mock('@alga-psa/authorization/recordCreateAuthorization', () => ({
  assertResourceOperationOpen: vi.fn(),
}));
vi.mock('@alga-psa/authorization/projectReadAuthorization', () => ({
  authorizeProjectRecordAccess: vi.fn(async (_trx: unknown, _tenant: string, _user: unknown, projectId: string) => {
    if (!state.allowedProjects.has(projectId)) throw new Error('Permission denied: Cannot read project');
  }),
}));
vi.mock('@alga-psa/inventory/lib', async () => ({
  ...(await import('@alga-psa/inventory/lib/materialAuthorization')),
  MaterialValidationError: class extends Error {},
  listMaterials: vi.fn(),
  addMaterial: vi.fn(),
  deleteMaterial: vi.fn(),
  updateProjectMaterialBilling: vi.fn(),
  queryProjectCatalogPickerItems: vi.fn(),
  queryServicePrices: vi.fn(),
  queryAvailableStockUnits: vi.fn(),
}));
vi.mock('@alga-psa/inventory/lib/consume', () => ({
  InsufficientStockError: class extends Error {},
  insufficientStockMessageFrom: (err: Error) => err.message,
  stockConflictResultFrom: () => null,
}));

import * as inventory from '@alga-psa/inventory/lib';
import { assertResourceOperationOpen } from '@alga-psa/authorization/recordCreateAuthorization';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { authorizeProjectRecordAccess } from '@alga-psa/authorization/projectReadAuthorization';
import {
  addProjectMaterial, deleteProjectMaterial, getProjectMaterialBillingOptions, getServicePrices,
  listAvailableStockUnitsForMaterial, listProjectMaterials,
  searchServiceCatalogForPicker, updateProjectMaterial,
} from './materialCatalogActions';

const input = {
  project_id: 'project-a', service_id: 'product-a',
  quantity: 1, rate: 100, currency_code: 'USD',
};
const billing = { rate: 200, billing_destination: 'next_project_invoice' as const };
const operations = [
  { name: 'list', run: () => listProjectMaterials('project-a'), service: inventory.listMaterials, args: ['project', 'project-a', state.user] },
  { name: 'add', run: () => addProjectMaterial(input), service: inventory.addMaterial, args: [{ ...input, parent_type: 'project', parent_id: 'project-a' }, state.user.user_id, { assetWarnings: [] }] },
  { name: 'update', run: () => updateProjectMaterial('material-a', billing), service: inventory.updateProjectMaterialBilling, args: ['material-a', billing] },
  { name: 'delete', run: () => deleteProjectMaterial('material-a'), service: inventory.deleteMaterial, args: ['project', 'material-a', state.user.user_id] },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(inventory.deleteMaterial).mockResolvedValue(true);
  vi.mocked(inventory.listMaterials).mockResolvedValue([]);
  state.tenant = 'tenant-a';
  state.permissions = new Set(['project:read', 'project:update', 'inventory:read', 'service:read']);
  state.allowedProjects = new Set(['project-a']);
  // Model the resolver's lookup against records from two tenants. Missing a tenant
  // predicate would expose material-b's parent and let the write reach inventory.
  const rows = [
    { tenant: 'tenant-a', project_material_id: 'material-a', project_id: 'project-a' },
    { tenant: 'tenant-b', project_material_id: 'material-b', project_id: 'project-a' },
  ];
  const tables: Record<string, typeof rows> = { project_materials: rows, project_billing_configs: [] };
  state.trx.mockImplementation((table: string) => ({
    where: (filter: Record<string, unknown>) => ({
      first: async () => tables[table].find(row => Object.entries(filter).every(([key, value]) => row[key as keyof typeof row] === value)),
    }),
  }));
});

describe('project material action boundaries', () => {
  it.each(operations)('$name delegates using the authenticated tenant and the authorization transaction', async ({ name, run, service, args }) => {
    await run();
    expect(authorizeProjectRecordAccess).toHaveBeenCalledWith(state.trx, state.tenant, state.user, 'project-a', name === 'list' ? 'read' : 'update');
    expect(service).toHaveBeenCalledExactlyOnceWith(state.trx, state.tenant, ...args);
    expect(vi.mocked(authorizeProjectRecordAccess).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(service).mock.invocationCallOrder[0]);
  });

  it.each(operations)('$name refuses inaccessible projects before reading or changing materials', async ({ run, service }) => {
    state.allowedProjects.clear();
    expect(isActionPermissionError(await run())).toBe(true);
    expect(service).not.toHaveBeenCalled();
  });

  it.each(operations)('$name refuses callers without coarse permission', async ({ run, service }) => {
    state.permissions.clear();
    expect(isActionPermissionError(await run())).toBe(true);
    expect(authorizeProjectRecordAccess).not.toHaveBeenCalled();
    expect(service).not.toHaveBeenCalled();
  });

  it.each(['update', 'delete'] as const)('%s treats foreign-tenant materials like missing materials', async operation => {
    const run = (id: string) => operation === 'update'
      ? updateProjectMaterial(id, billing) : deleteProjectMaterial(id);
    const missing = await run('missing');
    expect(isActionPermissionError(missing)).toBe(true);
    expect(await run('material-b')).toEqual(missing);
    expect(authorizeProjectRecordAccess).not.toHaveBeenCalled();
    expect(inventory.updateProjectMaterialBilling).not.toHaveBeenCalled();
    expect(inventory.deleteMaterial).not.toHaveBeenCalled();
  });

  it('returns delivered-asset warnings recorded by inventory alongside the added material', async () => {
    vi.mocked(inventory.addMaterial).mockImplementationOnce((async (_db: unknown, _tenant: unknown, _input: unknown, _by: unknown, internal: { assetWarnings?: string[] }) => {
      internal.assetWarnings?.push('An existing asset with serial S1 belongs to a different client.');
      return { project_material_id: 'material-new' };
    }) as any);
    expect(await addProjectMaterial(input)).toEqual({
      project_material_id: 'material-new',
      warnings: ['An existing asset with serial S1 belongs to a different client.'],
    });
  });

  it('returns the material data supplied by inventory for an authorized read', async () => {
    const materials = [{ project_material_id: 'material-a', ...input }];
    vi.mocked(inventory.listMaterials).mockResolvedValueOnce(materials as any);
    expect(await listProjectMaterials('project-a')).toEqual(materials);
  });

  it.each(['coarse permission', 'project scope'])('refuses billing option reads without %s before querying billing data', async restriction => {
    if (restriction === 'coarse permission') state.permissions.delete('project:read');
    else state.allowedProjects.clear();

    expect(isActionPermissionError(await getProjectMaterialBillingOptions('project-a'))).toBe(true);
    expect(state.trx).not.toHaveBeenCalled();
  });

  it('returns empty billing options for an accessible project without billing configuration', async () => {
    expect(await getProjectMaterialBillingOptions('project-a')).toEqual({ project_currency: null, entries: [] });
  });

  it.each(['tenant-a', 'tenant-b'])('passes authenticated scope through all catalog reads for %s', async tenant => {
    state.tenant = tenant;
    state.permissions.add('service:read');
    const options = { search: 'cable', item_kinds: ['product' as const] };
    vi.mocked(inventory.queryProjectCatalogPickerItems).mockResolvedValueOnce({ items: [], totalCount: 0 });
    await searchServiceCatalogForPicker(options);
    await getServicePrices('product-a');
    await listAvailableStockUnitsForMaterial('product-a');
    expect(inventory.queryProjectCatalogPickerItems).toHaveBeenCalledExactlyOnceWith(state.trx, tenant, state.user, options);
    expect(inventory.queryServicePrices).toHaveBeenCalledExactlyOnceWith(state.trx, tenant, 'product-a');
    expect(inventory.queryAvailableStockUnits).toHaveBeenCalledExactlyOnceWith(state.trx, tenant, 'product-a');
  });

  describe('catalog commercial access', () => {
    const catalogRow = { service_id: 'product-a', default_rate: 100, cost: 70, cost_currency: 'USD' };
    beforeEach(() => {
      state.user.user_type = 'internal';
      vi.mocked(inventory.queryProjectCatalogPickerItems).mockResolvedValue({ items: [{ ...catalogRow }] as any, totalCount: 1 });
      vi.mocked(inventory.queryServicePrices).mockResolvedValue([{ service_id: 'product-a', rate: 100 }] as any);
    });
    afterAll(() => { state.user.user_type = 'internal'; });

    it.each([
      ['a portal user', 'client', ['service:read', 'billing:read', 'service:update']],
      ['an internal user without service:read', 'internal', ['project:read', 'inventory:read', 'billing:read']],
    ])('returns nothing to %s and runs neither catalog query', async (_name, userType, grants) => {
      state.user.user_type = userType as string;
      state.permissions = new Set(grants as string[]);
      expect(await searchServiceCatalogForPicker({})).toEqual({ items: [], totalCount: 0 });
      expect(await getServicePrices('product-a')).toEqual([]);
      expect(inventory.queryProjectCatalogPickerItems).not.toHaveBeenCalled();
      expect(inventory.queryServicePrices).not.toHaveBeenCalled();
    });

    // Which values each row carries is decided in the shared query; the DB suite covers that.
    it('gives a service:read reader the rows and prices without inventory or cost grants', async () => {
      state.permissions = new Set(['service:read']);
      expect(await searchServiceCatalogForPicker({})).toEqual({ items: [catalogRow], totalCount: 1 });
      expect(await getServicePrices('product-a')).toEqual([{ service_id: 'product-a', rate: 100 }]);
    });

    it('keeps the seat technician refusal ahead of the commercial gate', async () => {
      state.permissions = new Set();
      const refusal = new Error('Permission denied: seat');
      vi.mocked(assertResourceOperationOpen).mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal);
      await expect(searchServiceCatalogForPicker({})).rejects.toBe(refusal);
      await expect(getServicePrices('product-a')).rejects.toBe(refusal);
      expect(inventory.queryProjectCatalogPickerItems).not.toHaveBeenCalled();
    });
  });
});
