import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MaterialValidationError } from '@alga-psa/inventory/lib';
import { TicketService } from '../../../lib/api/services/TicketService';
import { createTicketMaterialSchema } from '../../../lib/api/schemas/ticket';

// listMaterials / addMaterial default to the real core (the older cases below drive it with a mocked
// knex); the S6 cases override them per test to pin what the service forwards and returns.
const core = vi.hoisted(() => ({ listMaterials: vi.fn(), addMaterial: vi.fn() }));
vi.mock('@alga-psa/inventory/lib', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/inventory/lib')>();
  core.listMaterials.mockImplementation(actual.listMaterials);
  core.addMaterial.mockImplementation(actual.addMaterial);
  return { ...actual, listMaterials: core.listMaterials, addMaterial: core.addMaterial };
});

// tenantDb prepends where('<alias>.tenant', tenant) on the root builder, so
// where/select must chain back to the same builder before first() resolves.
function createFirstRowBuilder(row: unknown) {
  const builder = {
    where: vi.fn(() => builder),
    forUpdate: vi.fn(() => builder),
    select: vi.fn(() => builder),
    first: vi.fn().mockResolvedValue(row),
  };

  return builder;
}

function createInsertBuilder(insertSpy: ReturnType<typeof vi.fn>) {
  const builder = {
    where: vi.fn(() => builder),
    insert: insertSpy,
  };

  return builder;
}

describe('TicketService materials', () => {
  const ticketId = '123e4567-e89b-12d3-a456-426614174000';
  const materialId = '223e4567-e89b-12d3-a456-426614174000';
  const contractId = '423e4567-e89b-12d3-a456-426614174000';
  const context = {
    tenant: 'tenant-1',
    userId: 'user-1',
  } as any;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  const materialRow = (overrides: Record<string, unknown> = {}) => ({
    ticket_material_id: materialId,
    ticket_id: ticketId,
    client_id: 'client-1',
    service_id: 'service-1',
    service_name: 'SSD Drive',
    sku: 'SSD-1TB',
    quantity: 2,
    rate: 7500,
    currency_code: 'USD',
    is_billed: false,
    billing_mode: 'billable',
    contract_id: null,
    contract_name: null,
    asset_ownership: null,
    ...overrides,
  });

  it('T030: lists ticket materials through the core listMaterials read path (billing_mode, contract_name, asset_ownership included)', async () => {
    const service = new TicketService();
    const rows = [
      materialRow({ billing_mode: 'contract_covered', rate: 0, contract_id: contractId, contract_name: 'Gold Support' }),
      materialRow({ ticket_material_id: 'm-2', asset_ownership: 'msp', is_serialized: true, quantity_locked: true }),
    ];
    const knex = vi.fn() as any;
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex });
    core.listMaterials.mockResolvedValueOnce(rows);

    const result = await service.getTicketMaterials(ticketId, context);
    expect(result).toEqual(rows);
    expect(core.listMaterials).toHaveBeenCalledWith(knex, 'tenant-1', 'ticket', ticketId);
    for (const row of result) {
      expect(row).toHaveProperty('billing_mode');
      expect(row).toHaveProperty('contract_id');
      expect(row).toHaveProperty('contract_name');
      expect(row).toHaveProperty('asset_ownership');
    }
  });

  it('strips catalog_unit_cost / catalog_cost_currency from GET rows and from the POST response', async () => {
    const withCost = (row: Record<string, unknown>) => ({ ...row, catalog_unit_cost: 4200, catalog_cost_currency: 'USD' });
    const service = new TicketService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: vi.fn() });

    core.listMaterials.mockResolvedValueOnce([withCost(materialRow())]);
    const listed = await service.getTicketMaterials(ticketId, context);
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty('catalog_unit_cost');
    expect(listed[0]).not.toHaveProperty('catalog_cost_currency');
    expect(listed[0]).toMatchObject({ billing_mode: 'billable', service_name: 'SSD Drive' });

    // bigint rate can arrive from the driver as a string; the REST shape documents a number.
    core.listMaterials.mockResolvedValueOnce([materialRow({ rate: '140000' })]);
    const [stringRate] = await service.getTicketMaterials(ticketId, context);
    expect(stringRate.rate).toBe(140000);

    core.addMaterial.mockResolvedValueOnce({ ticket_material_id: materialId });
    core.listMaterials.mockResolvedValueOnce([withCost(materialRow())]);
    const created = await service.addTicketMaterial(ticketId, { service_id: 'service-1', quantity: 1, rate: 7500, currency_code: 'USD' }, context);
    expect(created).not.toHaveProperty('catalog_unit_cost');
    expect(created).not.toHaveProperty('catalog_cost_currency');
  });

  it('T031: returns an empty array when a ticket has no materials', async () => {
    const service = new TicketService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: vi.fn() });
    core.listMaterials.mockResolvedValueOnce([]);

    await expect(service.getTicketMaterials(ticketId, context)).resolves.toEqual([]);
  });

  describe('S6: billing_mode / contract_id / asset_ownership on add', () => {
    function setup(created = materialRow()) {
      const service = new TicketService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: vi.fn() });
      core.addMaterial.mockResolvedValueOnce({ ticket_material_id: materialId });
      core.listMaterials.mockResolvedValueOnce([created]);
      return service;
    }
    const base = { service_id: 'service-1', quantity: 1, rate: 0, currency_code: 'USD' };

    it('forwards a non_billable rate-0 row and returns the new fields', async () => {
      const service = setup(materialRow({ billing_mode: 'non_billable', rate: 0 }));
      const result = await service.addTicketMaterial(ticketId, { ...base, billing_mode: 'non_billable' }, context);
      expect(core.addMaterial).toHaveBeenCalledWith(
        expect.anything(), 'tenant-1',
        expect.objectContaining({ parent_type: 'ticket', parent_id: ticketId, billing_mode: 'non_billable', rate: 0, contract_id: null, asset_ownership: null }),
        'user-1',
        { assetWarnings: expect.any(Array) },
      );
      expect(result).toMatchObject({ billing_mode: 'non_billable', rate: 0, contract_id: null, asset_ownership: null });
    });

    it('forwards contract_covered + contract_id and returns contract_name', async () => {
      const service = setup(materialRow({ billing_mode: 'contract_covered', rate: 0, contract_id: contractId, contract_name: 'Gold Support' }));
      const result = await service.addTicketMaterial(ticketId, { ...base, billing_mode: 'contract_covered', contract_id: contractId }, context);
      expect(core.addMaterial).toHaveBeenCalledWith(
        expect.anything(), 'tenant-1',
        expect.objectContaining({ billing_mode: 'contract_covered', contract_id: contractId }),
        'user-1',
        { assetWarnings: expect.any(Array) },
      );
      expect(result).toMatchObject({ billing_mode: 'contract_covered', contract_id: contractId, contract_name: 'Gold Support' });
    });

    it('S44: returns the asset-link warnings the core recorded, and no warnings key when there are none', async () => {
      const service = new TicketService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: vi.fn() });
      core.addMaterial.mockImplementationOnce(async (_k: unknown, _t: string, _i: unknown, _u: unknown, internal: { assetWarnings: string[] }) => {
        internal.assetWarnings.push('serial belongs to a different client');
        return { ticket_material_id: materialId };
      });
      core.listMaterials.mockResolvedValueOnce([materialRow()]);
      const withWarning = await service.addTicketMaterial(ticketId, base, context);
      expect(withWarning.warnings).toEqual(['serial belongs to a different client']);

      core.addMaterial.mockResolvedValueOnce({ ticket_material_id: materialId });
      core.listMaterials.mockResolvedValueOnce([materialRow()]);
      expect(await service.addTicketMaterial(ticketId, base, context)).not.toHaveProperty('warnings');
    });

    it('forwards asset_ownership and leaves billing_mode undefined so the core defaults it', async () => {
      const service = setup(materialRow({ asset_ownership: 'msp' }));
      const result = await service.addTicketMaterial(ticketId, { ...base, rate: 7500, asset_ownership: 'msp' }, context);
      const input = core.addMaterial.mock.calls.at(-1)![2];
      expect(input.asset_ownership).toBe('msp');
      expect(input.billing_mode).toBeUndefined();
      expect(result.asset_ownership).toBe('msp');
    });

    it.each(['contract_id', 'rate'])('maps MaterialValidationError(%s) to a 400 ValidationError with that path', async (path) => {
      const service = new TicketService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: vi.fn() });
      core.addMaterial.mockRejectedValueOnce(new MaterialValidationError(`bad ${path}`, path));
      await expect(service.addTicketMaterial(ticketId, { ...base, billing_mode: 'contract_covered' }, context)).rejects.toMatchObject({
        statusCode: 400,
        details: [expect.objectContaining({ path: [path], message: `bad ${path}` })],
      });
    });

    it('still maps a ticket_id MaterialValidationError to 404', async () => {
      const service = new TicketService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: vi.fn() });
      core.addMaterial.mockRejectedValueOnce(new MaterialValidationError('Ticket not found', 'ticket_id'));
      await expect(service.addTicketMaterial(ticketId, base, context)).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  describe('S6: createTicketMaterialSchema', () => {
    const body = { service_id: '323e4567-e89b-12d3-a456-426614174000', quantity: 1, rate: 0, currency_code: 'usd' };
    const failPath = (input: Record<string, unknown>) => {
      const r = createTicketMaterialSchema.safeParse(input);
      return r.success ? null : r.error.issues[0].path;
    };

    it('accepts the new fields', () => {
      const r = createTicketMaterialSchema.parse({ ...body, billing_mode: 'contract_covered', contract_id: contractId, asset_ownership: 'client' });
      expect(r).toMatchObject({ billing_mode: 'contract_covered', contract_id: contractId, asset_ownership: 'client' });
      expect(createTicketMaterialSchema.parse({ ...body, contract_id: null, asset_ownership: null }).asset_ownership).toBeNull();
    });

    it('rejects an unknown billing_mode, an unknown asset_ownership and a negative rate with their field path', () => {
      expect(failPath({ ...body, billing_mode: 'free' })).toEqual(['billing_mode']);
      expect(failPath({ ...body, asset_ownership: 'vendor' })).toEqual(['asset_ownership']);
      expect(failPath({ ...body, rate: -1 })).toEqual(['rate']);
      expect(failPath({ ...body, contract_id: 'not-a-uuid' })).toEqual(['contract_id']);
    });
  });

  it('T032/T033: creates a material with valid data and resolves client_id from the ticket', async () => {
    const service = new TicketService();
    const insertSpy = vi.fn(() => ({
      returning: vi.fn().mockResolvedValue([{ ticket_material_id: materialId }]),
    }));
    const ticketBuilder = createFirstRowBuilder({ ticket_id: ticketId, client_id: 'client-1' });

    const knex = vi.fn((table: string) => {
      if (table === 'tickets') {
        return ticketBuilder;
      }

      if (table === 'service_catalog') {
        return createFirstRowBuilder({ service_id: 'service-1' });
      }

      // Untracked product: the materials service skips stock consumption.
      if (table === 'product_inventory_settings') {
        return createFirstRowBuilder(undefined);
      }

      if (table === 'ticket_materials') {
        return createInsertBuilder(insertSpy);
      }

      throw new Error(`Unexpected table ${table}`);
    }) as any;
    knex.transaction = (fn: any) => fn(knex);

    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex });
    vi.spyOn(service as any, 'getTicketMaterialById').mockResolvedValue({
      ticket_material_id: materialId,
      ticket_id: ticketId,
      client_id: 'client-1',
      service_id: 'service-1',
      service_name: 'SSD Drive',
      sku: 'SSD-1TB',
      quantity: 2,
      rate: 7500,
      currency_code: 'USD',
      is_billed: false,
    });

    const result = await service.addTicketMaterial(ticketId, {
      service_id: 'service-1',
      quantity: 2,
      rate: 7500,
      currency_code: 'USD',
      description: 'Replacement drive',
    }, context);

    expect(ticketBuilder.where).toHaveBeenCalledWith({ tenant: 'tenant-1', ticket_id: ticketId });
    expect(insertSpy).toHaveBeenCalledWith(expect.objectContaining({
      ticket_id: ticketId,
      client_id: 'client-1',
      service_id: 'service-1',
      quantity: 2,
      rate: 7500,
      currency_code: 'USD',
      description: 'Replacement drive',
      is_billed: false,
      tenant: 'tenant-1',
    }));
    expect(result).toMatchObject({
      ticket_material_id: materialId,
      service_name: 'SSD Drive',
      sku: 'SSD-1TB',
    });
  });

  it('T034: rejects invalid quantity and rate values', async () => {
    const service = new TicketService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: vi.fn() });

    await expect(service.addTicketMaterial(ticketId, {
      service_id: 'service-1',
      quantity: 0,
      rate: 7500,
      currency_code: 'USD',
    } as any, context)).rejects.toMatchObject({
      details: [expect.objectContaining({ path: ['quantity'], message: 'quantity must be greater than 0' })],
    });

    await expect(service.addTicketMaterial(ticketId, {
      service_id: 'service-1',
      quantity: 1,
      rate: -1,
      currency_code: 'USD',
    } as any, context)).rejects.toMatchObject({
      details: [expect.objectContaining({ path: ['rate'], message: 'rate must be 0 or greater' })],
    });
  });

  it('T035: rejects a service_id that is not a product in the catalog', async () => {
    const service = new TicketService();
    const knex = vi.fn((table: string) => {
      if (table === 'tickets') {
        return createFirstRowBuilder({ ticket_id: ticketId, client_id: 'client-1' });
      }

      if (table === 'service_catalog') {
        return createFirstRowBuilder(null);
      }

      throw new Error(`Unexpected table ${table}`);
    }) as any;
    knex.transaction = (fn: any) => fn(knex);

    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex });

    await expect(service.addTicketMaterial(ticketId, {
      service_id: 'service-404',
      quantity: 1,
      rate: 7500,
      currency_code: 'USD',
    }, context)).rejects.toMatchObject({
      details: [expect.objectContaining({ path: ['service_id'], message: 'service_id must reference an existing product' })],
    });
  });
});
