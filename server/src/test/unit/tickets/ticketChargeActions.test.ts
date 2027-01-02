import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  permission: vi.fn(),
  recordAccess: vi.fn(),
  connect: vi.fn(),
  facade: vi.fn(),
  consume: vi.fn(),
  movement: vi.fn(),
  signal: vi.fn(),
  publish: vi.fn(),
  tenantJoin: vi.fn(),
  addMaterial: vi.fn(),
  validateBilling: vi.fn(),
  TicketRecordAccessDeniedError: class extends Error {
    constructor() {
      super('Permission denied: Cannot access ticket');
      this.name = 'TicketRecordAccessDeniedError';
    }
  },
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => action({ user_id: 'technician', user_type: 'internal' }, { tenant: 'tenant-a' }, ...args),
  hasPermission: mocks.permission,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: mocks.permission }));
vi.mock('@alga-psa/authorization/rbac', () => ({ hasPermission: mocks.permission }));
vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: mocks.recordAccess,
  TicketRecordAccessDeniedError: mocks.TicketRecordAccessDeniedError,
  TicketRecordNotFoundError: class extends Error {},
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: mocks.connect,
  tenantDb: mocks.facade,
  withTransaction: (_db: unknown, callback: (trx: object) => unknown) => callback({}),
}));
vi.mock('@alga-psa/inventory/lib', async () => ({
  // The real gates, so these cases still fail when the record or permission check is dropped.
  ...(await import('@alga-psa/inventory/lib/materialAuthorization')),
  MaterialValidationError: class extends Error {
    constructor(message: string, readonly path: string) { super(message); }
  },
  addMaterial: mocks.addMaterial,
  validateTicketMaterialBilling: mocks.validateBilling,
  queryActiveClientContracts: vi.fn(),
  recordStockConsumption: mocks.consume,
  recordStockMovement: mocks.movement,
  collectStockLowSignalAfterConsume: mocks.signal,
  publishInventoryEvent: mocks.publish,
}));
vi.mock('@alga-psa/inventory/lib/consume', () => ({
  InsufficientStockError: class extends Error {},
  stockConflictResultFrom: vi.fn(),
}));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  CodedError: class extends Error {
    constructor(message: string, readonly code: string, readonly messageKey?: string) { super(message); }
  },
  actionError: (actionError: string, messageKey?: string) => ({ actionError, messageKey }),
  permissionError: (permissionError: string) => ({ permissionError }),
}));

import {
  addTicketFixedFeeService, deleteTicketFixedFeeService,
  listTicketFixedFeeServices, updateTicketFixedFeeService,
} from '@alga-psa/tickets/actions/ticketFixedFeeActions';
import { TicketRecordAccessDeniedError } from '@alga-psa/authorization/ticketRecordAuthorization';
import { MaterialValidationError } from '@alga-psa/inventory/lib';
import { addTicketMaterial, getTicketCatalogCategories, searchServiceCatalogForPicker, updateTicketMaterial } from '@alga-psa/tickets/actions/materialCatalogActions';

const ticketId = '123e4567-e89b-42d3-a456-426614174000';
const serviceId = '223e4567-e89b-42d3-a456-426614174000';
const entryId = '323e4567-e89b-42d3-a456-426614174000';

function query(row: Record<string, unknown> | undefined, rows: Record<string, unknown>[] = []) {
  const builder = {
    where: vi.fn(() => builder),
    whereIn: vi.fn(() => builder),
    distinct: vi.fn(() => builder),
    orderBy: vi.fn(() => builder),
    forUpdate: vi.fn(() => builder),
    forShare: vi.fn(() => builder),
    first: vi.fn(async () => row),
    select: vi.fn(() => builder),
    then: (resolve: (value: Record<string, unknown>[]) => unknown, reject: (error: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject),
    insert: vi.fn(() => builder),
    returning: vi.fn(async () => [{ entry_id: entryId }]),
    update: vi.fn(async () => 1),
    delete: vi.fn(async () => 1),
  };
  return builder;
}

let tables: Record<string, ReturnType<typeof query>>;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.permission.mockResolvedValue(true);
  mocks.recordAccess.mockResolvedValue({});
  mocks.connect.mockResolvedValue({ knex: {} });
  mocks.consume.mockResolvedValue({ consumed: true });
  mocks.signal.mockResolvedValue(null);
  mocks.validateBilling.mockImplementation(async (_trx, _tenant, _client, fields) => fields);
  tables = {
    tickets: query({ client_id: 'client-a' }),
    service_catalog: query({ service_id: serviceId }),
    service_prices: query({ rate: '2500' }),
    ticket_fixed_fee_services: query({ rate: '2500', is_billed: false, ticket_id: ticketId }),
    'ticket_fixed_fee_services as f': query(undefined, [{ entry_id: entryId }]),
    ticket_materials: query({
      ticket_id: ticketId, service_id: serviceId, client_id: 'client-a', quantity: 4, rate: 2500, is_billed: false,
    }),
    product_inventory_settings: query({ track_stock: true, is_serialized: false }),
    stock_movements: query(undefined, [{
      movement_type: 'consume', quantity: 4, from_location_id: 'original-location',
      unit_id: null, cogs_cost: 1200, cost_currency: 'USD',
    }]),
  };
  mocks.facade.mockImplementation(() => ({
    table: (name: string) => {
      if (!tables[name]) throw new Error(`Unexpected table: ${name}`);
      return tables[name];
    },
    tenantJoin: mocks.tenantJoin,
  }));
});

describe('ticket fixed-fee actions', () => {
  it('omits catalog categories when service read permission is missing', async () => {
    mocks.permission.mockResolvedValue(false);
    expect(await getTicketCatalogCategories()).toEqual([]);
    expect(mocks.permission).toHaveBeenCalledWith(expect.anything(), 'service', 'read', {});
    expect(mocks.facade).not.toHaveBeenCalled();
  });

  it('omits catalog categories when inventory read permission is missing', async () => {
    mocks.permission.mockImplementation(async (_user: unknown, resource: string) => resource === 'service');
    expect(await getTicketCatalogCategories()).toEqual([]);
    expect(mocks.permission).toHaveBeenCalledWith(expect.anything(), 'inventory', 'read', {});
    expect(mocks.facade).not.toHaveBeenCalled();
  });

  it('loads only categories holding active items in the picker scope through the tenant facade', async () => {
    const categories = query(undefined, [{ category_id: serviceId, category_name: 'Software', display_order: 1 }]);
    tables['service_categories as c'] = categories;
    expect(await getTicketCatalogCategories({ item_kinds: ['service'], billing_methods: ['fixed'] }))
      .toEqual([{ category_id: serviceId, category_name: 'Software' }]);
    expect(mocks.facade).toHaveBeenCalledWith({}, 'tenant-a');
    expect(mocks.tenantJoin).toHaveBeenCalledWith(categories, 'service_catalog as sc', 'sc.category_id', 'c.category_id');
    expect(categories.where).toHaveBeenCalledWith('sc.is_active', true);
    expect(categories.whereIn).toHaveBeenCalledWith('sc.item_kind', ['service']);
    expect(categories.whereIn).toHaveBeenCalledWith('sc.billing_method', ['fixed']);
    expect(categories.orderBy).toHaveBeenCalledWith('c.display_order', 'asc');
  });

  it('does not restrict billing methods when the picker scope omits them', async () => {
    const categories = query(undefined, []);
    tables['service_categories as c'] = categories;
    await getTicketCatalogCategories({ item_kinds: ['product'] });
    expect(categories.whereIn).toHaveBeenCalledOnce();
    expect(categories.whereIn).toHaveBeenCalledWith('sc.item_kind', ['product']);
  });

  it('rejects unknown category scope values before querying', async () => {
    await expect(getTicketCatalogCategories({ item_kinds: ['bundle' as 'product'] })).rejects.toThrow();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it('rejects invalid catalog category IDs before querying', async () => {
    await expect(searchServiceCatalogForPicker({ category_id: 'invalid' })).rejects.toThrow();
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  const input = { ticket_id: ticketId, service_id: serviceId, quantity: 2, currency_code: 'USD', description: ' Setup ' };

  it('requires ticket update permission before accessing data', async () => {
    mocks.permission.mockResolvedValue(false);
    expect(await addTicketFixedFeeService(input)).toHaveProperty('permissionError');
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it.each([
    ['edit service', () => updateTicketFixedFeeService(entryId, { quantity: 3, description: '' })],
    ['remove service', () => deleteTicketFixedFeeService(entryId)],
    ['edit material', () => updateTicketMaterial(entryId, { quantity: 3, description: '' })],
  ] as const)('requires ticket update permission to %s', async (_name, mutate) => {
    mocks.permission.mockResolvedValue(false);
    expect(await mutate()).toHaveProperty('permissionError');
    expect(mocks.permission.mock.calls[0]?.slice(1, 3)).toEqual(['ticket', 'update']);
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.movement).not.toHaveBeenCalled();
  });

  it('checks record-level access before it can read fixed-fee charges', async () => {
    mocks.recordAccess.mockRejectedValue(new TicketRecordAccessDeniedError());
    expect(await listTicketFixedFeeServices(ticketId)).toHaveProperty('permissionError');
    expect(mocks.recordAccess).toHaveBeenCalledWith(expect.objectContaining({
      tenant: 'tenant-a',
      user: expect.anything(),
      ticketId,
      action: 'read',
    }));
  });

  it.each([
    ['add', () => addTicketFixedFeeService(input), 'tickets', 'features/tickets:fixedFeeServices.errors.ticketMissing'],
    ['edit', () => updateTicketFixedFeeService(entryId, { quantity: 3, description: '' }), 'ticket_fixed_fee_services', 'features/tickets:chargeEdit.errors.notEditable'],
    ['remove', () => deleteTicketFixedFeeService(entryId), 'ticket_fixed_fee_services', 'features/tickets:fixedFeeServices.errors.cannotDelete'],
  ] as const)('reports an inaccessible record like a missing one before it can %s fixed-fee charges', async (_name, action, lookupTable, messageKey) => {
    const entries = tables.ticket_fixed_fee_services;
    mocks.recordAccess.mockRejectedValue(new TicketRecordAccessDeniedError());
    const denied = await action();
    expect(denied).not.toHaveProperty('permissionError');
    expect(denied).toHaveProperty('messageKey', messageKey);
    expect(mocks.recordAccess).toHaveBeenCalledWith(expect.objectContaining({
      tenant: 'tenant-a',
      user: expect.anything(),
      ticketId,
      action: 'update',
    }));
    expect(entries.insert).not.toHaveBeenCalled();
    expect(entries.update).not.toHaveBeenCalled();
    expect(entries.delete).not.toHaveBeenCalled();

    mocks.recordAccess.mockClear();
    tables[lookupTable] = query(undefined);
    expect(await action()).toEqual(denied);
    expect(mocks.recordAccess).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, 2147483648, NaN])('rejects invalid quantity %s', async (quantity) => {
    expect(await addTicketFixedFeeService({ ...input, quantity })).toHaveProperty('actionError');
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it('uses the catalog currency price and derives client from the ticket', async () => {
    await addTicketFixedFeeService(input);
    expect(mocks.recordAccess).toHaveBeenCalledWith(expect.objectContaining({
      ticketId,
      action: 'update',
    }));
    expect(mocks.facade).toHaveBeenCalledWith({}, 'tenant-a');
    expect(tables.service_catalog.where).toHaveBeenCalledWith({
      service_id: serviceId, item_kind: 'service', billing_method: 'fixed', is_active: true,
    });
    expect(tables.service_prices.where).toHaveBeenCalledWith({ service_id: serviceId, currency_code: 'USD' });
    expect(tables.ticket_fixed_fee_services.insert).toHaveBeenCalledWith({
      tenant: 'tenant-a', ...input, client_id: 'client-a', rate: 2500, description: 'Setup',
    });
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it.each(['tickets', 'service_catalog', 'service_prices'])('refuses missing %s', async (table) => {
    tables[table].first.mockResolvedValue(undefined);
    expect(await addTicketFixedFeeService(input)).toHaveProperty('actionError');
    expect(tables.ticket_fixed_fee_services.insert).not.toHaveBeenCalled();
  });

  it('lists only the requested ticket through the tenant facade', async () => {
    expect(await listTicketFixedFeeServices(ticketId)).toEqual([{ entry_id: entryId }]);
    expect(mocks.recordAccess).toHaveBeenCalledWith(expect.objectContaining({
      ticketId,
      action: 'read',
    }));
    expect(tables['ticket_fixed_fee_services as f'].where).toHaveBeenCalledWith('f.ticket_id', ticketId);
  });

  it('does not convert unexpected authorization or database failures into permission errors', async () => {
    const databaseError = new Error('database unavailable');
    mocks.recordAccess.mockRejectedValue(databaseError);
    await expect(listTicketFixedFeeServices(ticketId)).rejects.toBe(databaseError);
  });

  it('conditionally deletes only unbilled entries', async () => {
    tables.ticket_fixed_fee_services.delete.mockResolvedValue(0);
    expect(await deleteTicketFixedFeeService(entryId)).toHaveProperty('actionError');
    expect(mocks.recordAccess).toHaveBeenCalledWith(expect.objectContaining({
      ticketId,
      action: 'update',
    }));
    expect(tables.ticket_fixed_fee_services.where).toHaveBeenCalledWith({ entry_id: entryId, is_billed: false });
  });

  it('locks and updates quantity/description without changing the catalog price', async () => {
    await updateTicketFixedFeeService(entryId, { quantity: 3, description: ' Custom setup ' });
    expect(mocks.recordAccess).toHaveBeenCalledWith(expect.objectContaining({
      ticketId,
      action: 'update',
    }));
    expect(tables.ticket_fixed_fee_services.forUpdate).toHaveBeenCalled();
    expect(tables.ticket_fixed_fee_services.update).toHaveBeenCalledWith({
      quantity: 3, description: 'Custom setup', updated_at: expect.any(String),
    });
  });

  it('does not edit billed entries', async () => {
    tables.ticket_fixed_fee_services.first.mockResolvedValue({ is_billed: true });
    expect(await updateTicketFixedFeeService(entryId, { quantity: 3, description: '' })).toHaveProperty('actionError');
    expect(tables.ticket_fixed_fee_services.update).not.toHaveBeenCalled();
  });

  it('does not mask unexpected database failures', async () => {
    tables.tickets.first.mockRejectedValue(new Error('database unavailable'));
    await expect(addTicketFixedFeeService(input)).rejects.toThrow('database unavailable');
  });
});

describe('ticket material editing', () => {
  const contractId = '423e4567-e89b-42d3-a456-426614174000';
  const contractError = {
    actionError: 'Choose an active contract or continue without one.',
    messageKey: 'features/tickets:errors.material.contractUnavailable',
  };

  it('returns the same technician-facing contract error when adding or editing a material', async () => {
    const rejection = new MaterialValidationError('contract_id must belong to an active contract', 'contract_id');
    const billing = { rate: 0, billing_mode: 'contract_covered' as const, contract_id: contractId };
    mocks.addMaterial.mockRejectedValueOnce(rejection);
    mocks.validateBilling.mockRejectedValueOnce(rejection);
    await expect(addTicketMaterial({
      ticket_id: ticketId, service_id: serviceId, quantity: 4, currency_code: 'USD', ...billing,
    })).resolves.toEqual(contractError);
    await expect(updateTicketMaterial(entryId, { quantity: 4, description: '', ...billing })).resolves.toEqual(contractError);
    expect(tables.ticket_materials.update).not.toHaveBeenCalled();
  });

  it('keeps the stored contract when editing a description after that contract expires', async () => {
    tables.ticket_materials.first.mockResolvedValue({
      ticket_id: ticketId, client_id: 'client-a', quantity: 4, rate: 0,
      is_billed: false, billing_mode: 'contract_covered', contract_id: contractId,
    });
    mocks.validateBilling.mockImplementationOnce(async (_trx, _tenant, _client, fields) => {
      if (fields.contract_id) throw new MaterialValidationError('Expired contract', 'contract_id');
      return fields;
    });
    await expect(updateTicketMaterial(entryId, {
      quantity: 4, description: 'Changed', billing_mode: 'contract_covered', contract_id: contractId,
    })).resolves.toBeUndefined();
    expect(tables.ticket_materials.update).toHaveBeenCalledWith(expect.objectContaining({
      description: 'Changed', rate: 0, billing_mode: 'contract_covered', contract_id: contractId,
    }));
  });

  it('resolves omitted empty coverage from the locked material row', async () => {
    tables.ticket_materials.first.mockResolvedValue({
      ticket_id: ticketId, client_id: 'material-client', quantity: 4, rate: '0',
      is_billed: false, billing_mode: 'contract_covered', contract_id: null,
    });
    await expect(updateTicketMaterial(entryId, { quantity: 4, description: 'Description only' })).resolves.toBeUndefined();
    expect(tables.ticket_materials.forUpdate).toHaveBeenCalled();
    expect(tables.ticket_materials.update).toHaveBeenCalledWith(expect.objectContaining({
      description: 'Description only', rate: 0, billing_mode: 'contract_covered', contract_id: null,
    }));
  });

  it('validates new attachments against the stored material client', async () => {
    tables.ticket_materials.first.mockResolvedValue({
      ticket_id: ticketId, client_id: 'material-client', quantity: 4, rate: '0',
      is_billed: false, billing_mode: 'contract_covered', contract_id: null,
    });
    await updateTicketMaterial(entryId, { quantity: 4, description: '', contract_id: contractId });
    expect(mocks.validateBilling).toHaveBeenCalledWith({}, 'tenant-a', 'material-client', {
      billing_mode: 'contract_covered', rate: 0, contract_id: contractId,
    });
  });

  it('requires record-level ticket authorization before editing a material', async () => {
    mocks.recordAccess.mockRejectedValue(new TicketRecordAccessDeniedError());
    expect(await updateTicketMaterial(entryId, { quantity: 4, description: ' Changed ' })).toHaveProperty('permissionError');
    expect(mocks.recordAccess).toHaveBeenCalledWith(expect.objectContaining({
      tenant: 'tenant-a',
      ticketId,
      action: 'update',
    }));
    expect(tables.ticket_materials.update).not.toHaveBeenCalled();
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.movement).not.toHaveBeenCalled();
  });

  it('does not touch stock on a description-only edit', async () => {
    await updateTicketMaterial(entryId, { quantity: 4, description: ' Changed ' });
    expect(tables.product_inventory_settings.first).not.toHaveBeenCalled();
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.movement).not.toHaveBeenCalled();
    expect(tables.ticket_materials.update).toHaveBeenCalledWith({
      quantity: 4, description: 'Changed', updated_at: expect.any(String),
      rate: 2500, billing_mode: 'billable', contract_id: null,
    });
  });

  it('consumes only the increase at the original location', async () => {
    const signal = { service_id: serviceId };
    mocks.signal.mockResolvedValue(signal);
    await updateTicketMaterial(entryId, { quantity: 6, description: '' });
    expect(tables.ticket_materials.forUpdate).toHaveBeenCalled();
    expect(mocks.consume).toHaveBeenCalledWith({}, 'tenant-a', expect.objectContaining({
      quantity: 2, location_id: 'original-location', source_doc_id: entryId,
    }));
    expect(mocks.publish).toHaveBeenCalledWith('INVENTORY_STOCK_LOW', signal);
  });

  it('returns a reduction with proportional negative extended COGS', async () => {
    await updateTicketMaterial(entryId, { quantity: 3, description: '' });
    expect(mocks.movement).toHaveBeenCalledWith({}, 'tenant-a', expect.objectContaining({
      movement_type: 'return_restock', quantity: 1, to_location_id: 'original-location',
      cogs_cost: -300, cost_currency: 'USD',
    }));
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it('uses net movement quantity and cost after a prior reduction', async () => {
    tables.stock_movements.select.mockResolvedValue([
      { movement_type: 'consume', quantity: 6, from_location_id: 'original-location', cogs_cost: 1800, cost_currency: 'USD' },
      { movement_type: 'return_restock', quantity: 2, cogs_cost: -600, cost_currency: 'USD' },
    ]);
    await updateTicketMaterial(entryId, { quantity: 2, description: '' });
    expect(mocks.movement).toHaveBeenCalledWith({}, 'tenant-a', expect.objectContaining({ quantity: 2, cogs_cost: -600 }));
  });

  it('rejects serialized quantity changes', async () => {
    tables.product_inventory_settings.first.mockResolvedValue({ track_stock: true, is_serialized: true });
    expect(await updateTicketMaterial(entryId, { quantity: 2, description: '' })).toHaveProperty('actionError');
    expect(tables.ticket_materials.update).not.toHaveBeenCalled();
  });

  it('rejects tracking changes rather than fabricating a stock balance', async () => {
    tables.stock_movements.select.mockResolvedValue([]);
    expect(await updateTicketMaterial(entryId, { quantity: 2, description: '' })).toHaveProperty('actionError');
    expect(tables.ticket_materials.update).not.toHaveBeenCalled();
  });

  it('does not persist edits after a stock refusal', async () => {
    const { InsufficientStockError } = await import('@alga-psa/inventory/lib/consume');
    mocks.consume.mockRejectedValueOnce(new InsufficientStockError('Insufficient stock', 0));
    expect(await updateTicketMaterial(entryId, { quantity: 6, description: '' })).toHaveProperty('actionError');
    expect(tables.ticket_materials.update).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it('does not edit billed materials', async () => {
    tables.ticket_materials.first.mockResolvedValue({ is_billed: true });
    expect(await updateTicketMaterial(entryId, { quantity: 2, description: '' })).toHaveProperty('actionError');
    expect(tables.ticket_materials.update).not.toHaveBeenCalled();
  });
});
