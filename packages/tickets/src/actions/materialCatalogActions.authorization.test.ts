// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  currentUser: null as any,
  tenant: 'tenant-1',
  permissions: new Set<string>(),
  visibleTickets: new Set<string>(),
  ticketMaterial: null as { tenant: string; ticket_material_id: string; ticket_id: string } | null,
  permission: vi.fn(),
  createTenantKnex: vi.fn(),
  withTransaction: vi.fn(),
  tenantDb: vi.fn(),
  queryTenant: undefined as string | undefined,
  authorizeTicket: vi.fn(),
  addMaterial: vi.fn(),
  deleteMaterial: vi.fn(),
  listMaterials: vi.fn(),
  queryCatalog: vi.fn(),
  queryPrices: vi.fn(),
  queryContracts: vi.fn(),
  queryAvailable: vi.fn(),
  queryCategories: vi.fn(),
  updateMaterial: vi.fn(),
  TicketRecordAccessDeniedError: class extends Error {
    constructor() {
      super('Permission denied: Cannot access ticket');
      this.name = 'TicketRecordAccessDeniedError';
    }
  },
  TicketRecordNotFoundError: class extends Error {},
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: any[]) => action(h.currentUser, { tenant: h.tenant }, ...args),
}));
vi.mock('@alga-psa/authorization/rbac', () => ({ hasPermission: (...args: any[]) => h.permission(...args) }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => h.createTenantKnex(...args),
  withTransaction: (...args: any[]) => h.withTransaction(...args),
  tenantDb: (...args: any[]) => h.tenantDb(...args),
}));
vi.mock('@alga-psa/inventory/lib', async () => ({
  ...(await import('@alga-psa/inventory/lib/materialAuthorization')),
  addMaterial: (...args: any[]) => h.addMaterial(...args),
  deleteMaterial: (...args: any[]) => h.deleteMaterial(...args),
  listMaterials: (...args: any[]) => h.listMaterials(...args),
  MaterialValidationError: class MaterialValidationError extends Error {},
  validateTicketMaterialBilling: async (_trx: unknown, _tenant: string, _client: unknown, fields: object) => fields,
  queryActiveClientContracts: (...args: any[]) => h.queryContracts(...args),
  queryAvailableStockUnits: (...args: any[]) => h.queryAvailable(...args),
  queryCatalogPickerItems: async (trx: any, tenant: string, user: any, options: any) => {
    const { canReadMaterialCatalog } = await import('@alga-psa/authorization/catalogQuery');
    return await canReadMaterialCatalog(trx, tenant, user)
      ? h.queryCatalog(trx, tenant, user, options)
      : { items: [], totalCount: 0 };
  },
  queryServicePrices: (...args: any[]) => h.queryPrices(...args),
}));
vi.mock('@alga-psa/inventory/lib/consume', () => ({
  InsufficientStockError: class InsufficientStockError extends Error {},
  stockConflictResultFrom: () => null,
}));
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: (...args: any[]) => h.authorizeTicket(...args),
  TicketRecordAccessDeniedError: h.TicketRecordAccessDeniedError,
  TicketRecordNotFoundError: h.TicketRecordNotFoundError,
}));

import {
  addTicketMaterial,
  deleteTicketMaterial,
  getClientDefaultCurrencyForMaterial,
  getTicketCatalogCategories,
  getServicePrices,
  listClientActiveContractsForMaterial,
  listTicketMaterials,
  searchServiceCatalogForPicker,
  updateTicketMaterial,
} from './materialCatalogActions';

const ticketMaterialId = 'material-1';
const currencyClientId = 'a8580000-0000-4000-8000-0000000000c9';
const currencyTicketId = 'a8580000-0000-4000-8000-0000000000a2';

function user(user_type: string = 'internal') {
  return { user_id: 'user-1', user_type, tenant: h.tenant };
}

function setPermission(resource: string, action: string, allowed: boolean) {
  const key = `${resource}:${action}`;
  if (allowed) h.permissions.add(key);
  else h.permissions.delete(key);
}

function categoryQuery() {
  const builder: any = {
    distinct: () => builder,
    where: () => builder,
    whereIn: () => builder,
    orderBy: () => builder,
    then: (resolve: (rows: unknown) => unknown, reject: (error: unknown) => unknown) =>
      Promise.resolve(h.queryCategories()).then(resolve, reject),
  };
  return builder;
}

function materialQuery(table: string) {
  if (table.startsWith('service_categories')) return categoryQuery();
  let tenantFilter: string | undefined;
  let materialFilter: string | undefined;
  const builder: any = {
    where: (values: Record<string, string>) => {
      tenantFilter = values.tenant ?? h.queryTenant;
      materialFilter = values.ticket_material_id;
      return builder;
    },
    forUpdate: () => builder,
    first: async () => {
      const material = h.ticketMaterial;
      if (table !== 'ticket_materials' || !material
        || material.tenant !== tenantFilter
        || material.ticket_material_id !== materialFilter) {
        return undefined;
      }
      return { ticket_id: material.ticket_id };
    },
  };
  return builder;
}

beforeEach(() => {
  h.currentUser = user();
  h.tenant = 'tenant-1';
  h.permissions = new Set(['ticket:read', 'ticket:update', 'service:read', 'inventory:read']);
  h.visibleTickets = new Set(['ticket-1']);
  h.ticketMaterial = { tenant: 'tenant-1', ticket_material_id: ticketMaterialId, ticket_id: 'ticket-1' };
  h.permission.mockReset().mockImplementation(async (_user: unknown, resource: string, action: string) =>
    h.permissions.has(`${resource}:${action}`));
  h.createTenantKnex.mockReset().mockResolvedValue({ knex: {} });
  h.withTransaction.mockReset().mockImplementation(async (_db: unknown, callback: (trx: any) => unknown) => {
    const trx: any = (table: string) => materialQuery(table);
    trx.commit = vi.fn();
    trx.rollback = vi.fn();
    return callback(trx);
  });
  h.tenantDb.mockReset().mockImplementation((conn: any, tenant: string) => ({
    table: (table: string) => {
      expect(tenant).toBe(h.tenant);
      h.queryTenant = tenant;
      return conn(table);
    },
    tenantJoin: (query: unknown) => query,
  }));
  h.queryCategories.mockReset().mockResolvedValue([{ category_id: 'category-1', category_name: 'Hardware', display_order: 1 }]);
  h.updateMaterial.mockReset();
  h.authorizeTicket.mockReset().mockImplementation(async ({ ticketId }: { ticketId: string }) => {
    if (!h.visibleTickets.has(ticketId)) throw new h.TicketRecordAccessDeniedError();
    return { ticket_id: ticketId };
  });
  h.addMaterial.mockReset().mockResolvedValue({ ticket_material_id: 'material-new' });
  h.deleteMaterial.mockReset().mockResolvedValue(true);
  h.listMaterials.mockReset().mockResolvedValue([{ ticket_material_id: ticketMaterialId }]);
  h.queryCatalog.mockReset().mockResolvedValue({ items: [{ service_id: 'service-1', cost: 17, cost_currency: 'USD', free_total: 2 }], totalCount: 1 });
  h.queryPrices.mockReset().mockResolvedValue([{ service_id: 'service-1', price: 20 }]);
  h.queryContracts.mockReset().mockResolvedValue([]);
  h.queryAvailable.mockReset();
});

describe('material catalog action authorization', () => {
  it('denies a material currency read when the ticket is inaccessible', async () => {
    await expect(getClientDefaultCurrencyForMaterial(currencyClientId, currencyTicketId))
      .resolves.toHaveProperty('permissionError');
    expect(h.authorizeTicket).toHaveBeenCalledWith(expect.objectContaining({ ticketId: currencyTicketId, action: 'read' }));
    expect(h.tenantDb).not.toHaveBeenCalled();
  });

  it('checks the requested currency belongs to the authorized ticket client', async () => {
    h.authorizeTicket.mockResolvedValue({ ticket_id: currencyTicketId, client_id: 'another-client' });
    await expect(getClientDefaultCurrencyForMaterial(currencyClientId, currencyTicketId))
      .resolves.toHaveProperty('permissionError');
    expect(h.tenantDb).not.toHaveBeenCalled();
  });

  it('conceals a missing ticket when loading its client currency', async () => {
    h.authorizeTicket.mockRejectedValue(new h.TicketRecordNotFoundError());
    await expect(getClientDefaultCurrencyForMaterial(currencyClientId, currencyTicketId))
      .resolves.toHaveProperty('permissionError', 'Permission denied: Cannot access ticket');
    expect(h.tenantDb).not.toHaveBeenCalled();
  });

  it('reads only the currency of the authorized ticket client', async () => {
    h.authorizeTicket.mockResolvedValue({ ticket_id: currencyTicketId, client_id: currencyClientId });
    const first = vi.fn().mockResolvedValue({ default_currency_code: ' EUR ' });
    const where = vi.fn().mockReturnValue({ first });
    const table = vi.fn().mockReturnValue({ where });
    h.tenantDb.mockReturnValue({ table });
    await expect(getClientDefaultCurrencyForMaterial(currencyClientId, currencyTicketId)).resolves.toBe('EUR');
    expect(h.authorizeTicket.mock.invocationCallOrder[0]).toBeLessThan(table.mock.invocationCallOrder[0]);
    expect(table).toHaveBeenCalledWith('clients');
    expect(where).toHaveBeenCalledWith({ client_id: currencyClientId });
    expect(first).toHaveBeenCalledWith('default_currency_code');
  });

  it('loads active contracts for the stored material client when editing an authorized ticket material', async () => {
    const materialId = 'a8580000-0000-4000-8000-0000000000e1';
    const storedClientId = 'a8580000-0000-4000-8000-0000000000c1';
    h.authorizeTicket.mockResolvedValue({ ticket_id: currencyTicketId, client_id: currencyClientId });
    h.queryContracts.mockResolvedValue([{ contract_id: 'contract-1', contract_name: 'Stored client plan' }]);
    const first = vi.fn().mockResolvedValue({ client_id: storedClientId });
    const where = vi.fn().mockReturnValue({ first });
    const table = vi.fn().mockReturnValue({ where });
    h.tenantDb.mockReturnValue({ table });
    await expect(listClientActiveContractsForMaterial(currencyTicketId, materialId))
      .resolves.toEqual([{ contract_id: 'contract-1', contract_name: 'Stored client plan' }]);
    expect(where).toHaveBeenCalledWith({ ticket_material_id: materialId, ticket_id: currencyTicketId });
    expect(h.queryContracts).toHaveBeenCalledWith(expect.anything(), h.tenant, storedClientId);
  });

  it('conceals a missing or mismatched material when loading edit contracts', async () => {
    const materialId = 'a8580000-0000-4000-8000-0000000000e1';
    h.authorizeTicket.mockResolvedValue({ ticket_id: currencyTicketId, client_id: currencyClientId });
    const first = vi.fn().mockResolvedValue(undefined);
    const where = vi.fn().mockReturnValue({ first });
    const table = vi.fn().mockReturnValue({ where });
    h.tenantDb.mockReturnValue({ table });
    await expect(listClientActiveContractsForMaterial(currencyTicketId, materialId))
      .resolves.toHaveProperty('permissionError', 'Permission denied: Cannot access material');
    expect(h.queryContracts).not.toHaveBeenCalled();
  });

  it('denies clients catalog and price reads before reaching internal catalog queries', async () => {
    h.currentUser = user('client');
    expect(await searchServiceCatalogForPicker({})).toEqual({ items: [], totalCount: 0 });
    expect(await getTicketCatalogCategories()).toEqual([]);
    expect(await getServicePrices('service-1')).toHaveProperty('permissionError');
    expect(h.queryCatalog).not.toHaveBeenCalled();
    expect(h.queryPrices).not.toHaveBeenCalled();
    expect(h.queryCategories).not.toHaveBeenCalled();
  });

  it('rejects a malformed catalog category filter with an actionable error', async () => {
    await expect(searchServiceCatalogForPicker({ category_id: 'not-a-uuid' }))
      .rejects.toThrow('Invalid service catalog category filter "not-a-uuid": expected a category UUID.');
    expect(h.queryCatalog).not.toHaveBeenCalled();
  });

  it('denies clients ticket material edits before any material lookup', async () => {
    h.currentUser = user('client');
    const result = await updateTicketMaterial(ticketMaterialId, { quantity: 2, description: '' });
    expect(result).toHaveProperty('permissionError', 'Permission denied: ticket update required');
    expect(h.permission).not.toHaveBeenCalled();
    expect(h.createTenantKnex).not.toHaveBeenCalled();
  });

  it('requires both MSP catalog and inventory read permissions for both catalog entry points', async () => {
    setPermission('inventory', 'read', false);
    expect(await searchServiceCatalogForPicker({})).toEqual({ items: [], totalCount: 0 });
    expect(await getTicketCatalogCategories()).toEqual([]);
    expect(await getServicePrices('service-1')).toHaveProperty('permissionError');
    expect(h.queryCatalog).not.toHaveBeenCalled();
    expect(h.queryPrices).not.toHaveBeenCalled();
    setPermission('inventory', 'read', true);
    setPermission('service', 'read', false);
    expect(await searchServiceCatalogForPicker({})).toEqual({ items: [], totalCount: 0 });
    expect(await getTicketCatalogCategories()).toEqual([]);
    expect(await getServicePrices('service-1')).toHaveProperty('permissionError');
    expect(h.queryCatalog).not.toHaveBeenCalled();
    expect(h.queryPrices).not.toHaveBeenCalled();
    expect(h.queryCategories).not.toHaveBeenCalled();
  });

  it('returns internal catalog results to an MSP principal with both read permissions', async () => {
    await expect(searchServiceCatalogForPicker({})).resolves.toMatchObject({ totalCount: 1 });
    await expect(getServicePrices('service-1')).resolves.toEqual([{ service_id: 'service-1', price: 20 }]);
    await expect(getTicketCatalogCategories()).resolves.toEqual([{ category_id: 'category-1', category_name: 'Hardware' }]);
    expect(h.queryCatalog).toHaveBeenCalledTimes(1);
    expect(h.queryPrices).toHaveBeenCalledTimes(1);
    expect(h.queryCategories).toHaveBeenCalledTimes(1);
  });

  it('returns an empty price list when the authorized query finds no prices', async () => {
    h.queryPrices.mockResolvedValue([]);
    await expect(getServicePrices('service-1')).resolves.toEqual([]);
    expect(h.queryPrices).toHaveBeenCalledExactlyOnceWith(expect.anything(), h.tenant, 'service-1');
  });

  it('denies clients protected material operations without invoking inventory mutations or reads', async () => {
    h.currentUser = user('client');
    const add = await addTicketMaterial({ ticket_id: 'ticket-1', service_id: 'service-1', quantity: 1, rate: 100, currency_code: 'USD' });
    const list = await listTicketMaterials('ticket-1');
    const remove = await deleteTicketMaterial(ticketMaterialId);
    expect(add).toHaveProperty('permissionError');
    expect(list).toHaveProperty('permissionError');
    expect(remove).toHaveProperty('permissionError');
    expect(h.addMaterial).not.toHaveBeenCalled();
    expect(h.deleteMaterial).not.toHaveBeenCalled();
    expect(h.listMaterials).not.toHaveBeenCalled();
  });

  it('requires the existing ticket read or update permission before touching protected material data', async () => {
    setPermission('ticket', 'update', false);
    expect(await addTicketMaterial({ ticket_id: 'ticket-1', service_id: 'service-1', quantity: 1, rate: 100, currency_code: 'USD' })).toHaveProperty('permissionError');
    expect(await deleteTicketMaterial(ticketMaterialId)).toHaveProperty('permissionError');
    setPermission('ticket', 'read', false);
    expect(await listTicketMaterials('ticket-1')).toHaveProperty('permissionError');
    expect(h.addMaterial).not.toHaveBeenCalled();
    expect(h.deleteMaterial).not.toHaveBeenCalled();
    expect(h.listMaterials).not.toHaveBeenCalled();
  });

  it('denies hidden ticket access and leaves material, stock, and asset operations untouched', async () => {
    h.visibleTickets.clear();
    const input = { ticket_id: 'hidden-ticket', service_id: 'service-1', quantity: 1, rate: 100, currency_code: 'USD' };
    expect(await addTicketMaterial(input)).toHaveProperty('permissionError');
    expect(await listTicketMaterials('hidden-ticket')).toHaveProperty('permissionError');
    expect(h.addMaterial).not.toHaveBeenCalled();
    expect(h.listMaterials).not.toHaveBeenCalled();
  });

  it('authorizes deletion against the actual tenant-scoped owning ticket', async () => {
    h.ticketMaterial = { tenant: 'tenant-1', ticket_material_id: ticketMaterialId, ticket_id: 'hidden-ticket' };
    h.visibleTickets.clear();
    expect(await deleteTicketMaterial(ticketMaterialId)).toHaveProperty('permissionError');
    expect(h.tenantDb).toHaveBeenCalledWith(expect.anything(), 'tenant-1');
    expect(h.authorizeTicket).toHaveBeenCalledWith(expect.objectContaining({ ticketId: 'hidden-ticket', action: 'update', tenant: 'tenant-1' }));
    expect(h.deleteMaterial).not.toHaveBeenCalled();
  });

  it('does not resolve or delete a material from another tenant', async () => {
    h.ticketMaterial = { tenant: 'tenant-2', ticket_material_id: ticketMaterialId, ticket_id: 'ticket-2' };
    expect(await deleteTicketMaterial(ticketMaterialId)).toHaveProperty('permissionError', 'Permission denied: Cannot access material');
    expect(h.authorizeTicket).not.toHaveBeenCalled();
    expect(h.deleteMaterial).not.toHaveBeenCalled();
  });

  it('refuses an edit for a missing material before loading the editable row', async () => {
    h.ticketMaterial = null;
    const missingId = '9fcef431-2048-4567-8cfa-eda84d449ccf';
    await expect(updateTicketMaterial(missingId, { quantity: 2, description: '' }))
      .resolves.toHaveProperty('permissionError', 'Permission denied: Cannot access material');
    expect(h.tenantDb).toHaveBeenCalledTimes(1);
    expect(h.authorizeTicket).not.toHaveBeenCalled();
  });

  it('returns delivered-asset warnings recorded by inventory alongside the added ticket material', async () => {
    h.addMaterial.mockImplementationOnce(async (_db: unknown, _tenant: unknown, _input: unknown, _by: unknown, internal: { assetWarnings?: string[] }) => {
      internal.assetWarnings?.push('The existing asset with serial S1 is already linked to another stock unit.');
      return { ticket_material_id: 'material-new' };
    });
    const input = { ticket_id: 'ticket-1', service_id: 'service-1', quantity: 1, rate: 100, currency_code: 'USD' };
    await expect(addTicketMaterial(input)).resolves.toEqual({
      ticket_material_id: 'material-new',
      warnings: ['The existing asset with serial S1 is already linked to another stock unit.'],
    });
  });

  it('continues authorized MSP reads, adds, and deletes with the requested ticket', async () => {
    const input = { ticket_id: 'ticket-1', service_id: 'service-1', quantity: 1, rate: 100, currency_code: 'USD' };
    await expect(listTicketMaterials('ticket-1')).resolves.toEqual([{ ticket_material_id: ticketMaterialId }]);
    await expect(addTicketMaterial(input)).resolves.toEqual({ ticket_material_id: 'material-new' });
    await expect(deleteTicketMaterial(ticketMaterialId)).resolves.toBeUndefined();
    expect(h.authorizeTicket).toHaveBeenCalledWith(expect.objectContaining({ ticketId: 'ticket-1', action: 'read', tenant: 'tenant-1' }));
    expect(h.authorizeTicket).toHaveBeenCalledWith(expect.objectContaining({ ticketId: 'ticket-1', action: 'update', tenant: 'tenant-1' }));
    expect(h.addMaterial).toHaveBeenCalledTimes(1);
    expect(h.deleteMaterial).toHaveBeenCalledTimes(1);
    expect(h.listMaterials).toHaveBeenCalledTimes(1);
    expect(h.authorizeTicket.mock.calls[0][0].trx).toBe(h.listMaterials.mock.calls[0][0]);
    expect(h.authorizeTicket.mock.calls[1][0].trx).toBe(h.addMaterial.mock.calls[0][0]);
    expect(h.authorizeTicket.mock.calls[2][0].trx).toBe(h.deleteMaterial.mock.calls[0][0]);
    expect(h.listMaterials).toHaveBeenCalledWith(expect.anything(), h.tenant, 'ticket', 'ticket-1', h.currentUser);
    expect(h.addMaterial).toHaveBeenCalledWith(expect.anything(), h.tenant,
      { ...input, parent_type: 'ticket', parent_id: 'ticket-1' }, h.currentUser.user_id, { assetWarnings: [] });
    expect(h.deleteMaterial).toHaveBeenCalledWith(expect.anything(), h.tenant, 'ticket', ticketMaterialId, h.currentUser.user_id);
    [h.listMaterials, h.addMaterial, h.deleteMaterial].forEach((operation, index) => {
      expect(h.authorizeTicket.mock.invocationCallOrder[index]).toBeLessThan(operation.mock.invocationCallOrder[0]);
    });
  });
});
