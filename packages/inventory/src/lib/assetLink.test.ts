import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAndLinkDeliveredAsset, unwindDeliveredAsset } from './assetLink';

const h = vi.hoisted(() => ({
  createAsset: vi.fn(),
  revalidatePath: vi.fn(),
  updates: [] as Array<{ table: string; values: unknown }>,
  inserts: [] as Array<{ table: string; row: Record<string, unknown> }>,
  deletes: [] as Array<{ table: string; where: Record<string, unknown> }>,
  firsts: {} as Record<string, unknown>,
  resolveAssetMatch: vi.fn(),
  checkOut: vi.fn(),
  checkIn: vi.fn(),
}));
// S44: matching and checkout have their own suites (assetMatchResolver.test.ts, assetIdentityReuse integration);
// here the matcher reports "no match" so the original create-and-link behaviour is what is asserted.
vi.mock('@alga-psa/assets/lib/assetMatchResolver', () => ({ resolveAssetMatch: h.resolveAssetMatch }));
vi.mock('@alga-psa/shared/models/assetCheckoutModel', () => ({ checkOut: h.checkOut, checkIn: h.checkIn }));
vi.mock('@alga-psa/assets/actions', () => ({ createAsset: h.createAsset }));
vi.mock('next/cache', () => ({ revalidatePath: (...args: unknown[]) => h.revalidatePath(...args) }));
vi.mock('@alga-psa/db', () => ({
  withTransaction: async (db: unknown, callback: (trx: unknown) => Promise<unknown>) => callback(db),
  admitOperationalWrite: vi.fn(async () => undefined),
  tenantDb: (trx: unknown) => trx,
}));

/** Query recorder: `first()` answers from h.firsts by table; mutations are captured. */
function database() {
  const db: any = (table: string) => {
    const builder: any = {
      where(w: Record<string, unknown>) { builder._where = w; return builder; },
      whereNull() { return builder; },
      whereNot() { return builder; },
      whereIn() { return builder; },
      select() { return builder; },
      orderBy() { return builder; },
      first: async () => (table in h.firsts ? h.firsts[table] : undefined),
      update: async (values: unknown) => { h.updates.push({ table, values }); return 1; },
      insert: async (row: Record<string, unknown>) => { h.inserts.push({ table, row }); return [row]; },
      delete: async () => { h.deletes.push({ table, where: builder._where ?? {} }); return 1; },
    };
    return builder;
  };
  db.fn = { now: () => '2026-11-05T00:00:00Z' };
  db.table = (t: string) => db(t); // the tenantDb mock returns trx; code calls .table(name)
  return db;
}

describe('delivered inventory asset identity', () => {
  beforeEach(() => {
    h.resolveAssetMatch.mockReset();
    h.resolveAssetMatch.mockResolvedValue({ outcome: 'none' });
    h.checkOut.mockReset();
    h.createAsset.mockReset();
    h.createAsset.mockResolvedValue({ asset_id: 'asset-1', asset_tag: 'FTS-00431' });
    h.revalidatePath.mockReset();
    h.updates = [];
    h.inserts = [];
    h.deletes = [];
    h.firsts = { product_inventory_settings: { default_asset_type: 'unknown' } };
  });

  it('delegates the physical tag to numbering and preserves the serial plus both inventory links', async () => {
    const result = await createAndLinkDeliveredAsset(database(), 'tenant-1', {
      unit: { unit_id: 'unit-1', serial_number: 'SERIAL-99' } as any,
      serviceId: 'service-1', serviceName: 'Laptop', clientId: 'client-1',
    });
    expect(result).toBe('asset-1');
    expect(h.createAsset.mock.calls[0][0]).toMatchObject({ client_id: 'client-1', serial_number: 'SERIAL-99' });
    expect(h.createAsset.mock.calls[0][0].asset_tag).toBeUndefined();
    expect(h.updates).toEqual([
      { table: 'assets', values: expect.objectContaining({ service_id: 'service-1', stock_unit_id: 'unit-1' }) },
      { table: 'stock_units', values: { asset_id: 'asset-1', updated_at: '2026-11-05T00:00:00Z' } },
    ]);
    expect(h.inserts).toHaveLength(0); // no parent context → no association row
  });

  it('does not turn an internal unit ID into a tag when the serial is absent', async () => {
    await createAndLinkDeliveredAsset(database(), 'tenant-1', {
      unit: { unit_id: 'internal-unit-2' } as any,
      serviceId: 'service-1', serviceName: 'Laptop', clientId: 'client-1',
    });
    expect(h.createAsset.mock.calls[0][0].asset_tag).toBeUndefined();
    expect(h.createAsset.mock.calls[0][0].serial_number).toBeUndefined();
  });

  it('associates the created asset with the delivering ticket and revalidates its page', async () => {
    await createAndLinkDeliveredAsset(database(), 'tenant-1', {
      unit: { unit_id: 'unit-1', serial_number: 'SERIAL-99' } as any,
      serviceId: 'service-1', serviceName: 'Laptop', clientId: 'client-1',
      parentType: 'ticket', parentId: 'ticket-1', createdBy: 'user-1',
    });
    expect(h.inserts).toEqual([
      {
        table: 'asset_associations',
        row: expect.objectContaining({
          tenant: 'tenant-1',
          asset_id: 'asset-1',
          entity_id: 'ticket-1',
          entity_type: 'ticket',
          relationship_type: 'affected',
          created_by: 'user-1',
        }),
      },
    ]);
    expect(h.revalidatePath.mock.calls.map((c) => c[0])).toEqual(['/msp/tickets/ticket-1', '/msp/assets']);
  });

  it("falls back to the tenant's earliest user for created_by", async () => {
    h.firsts.users = { user_id: 'audit-user-1' };
    await createAndLinkDeliveredAsset(database(), 'tenant-1', {
      unit: { unit_id: 'unit-1', serial_number: 'SERIAL-99' } as any,
      serviceId: 'service-1', serviceName: 'Laptop', clientId: 'client-1',
      parentType: 'project', parentId: 'project-1',
    });
    expect(h.inserts[0].row).toMatchObject({ created_by: 'audit-user-1', entity_type: 'project' });
    expect(h.revalidatePath.mock.calls.map((c) => c[0])).toEqual(['/msp/projects/project-1', '/msp/assets']);
  });

  it('seeds the built-in extension payload from the product default metadata', async () => {
    h.firsts.product_inventory_settings = {
      default_asset_type: 'workstation',
      default_asset_metadata: { os_type: 'Windows', os_version: '11 Pro' },
    };
    await createAndLinkDeliveredAsset(database(), 'tenant-1', {
      unit: { unit_id: 'unit-1', serial_number: 'SERIAL-99' } as any,
      serviceId: 'service-1', serviceName: 'Laptop', clientId: 'client-1',
    });
    expect(h.createAsset.mock.calls[0][0].workstation).toEqual({
      os_type: 'windows',
      os_version: '11 Pro',
      cpu_model: '',
      cpu_cores: null,
      ram_gb: null,
      storage_type: '',
      storage_capacity_gb: null,
      gpu_model: '',
      installed_software: [],
    });
  });

  it.each([
    ['no override, no product default', undefined, null, 'client'],
    ['product default only', undefined, 'msp', 'msp'],
    ['override wins over the product default', 'client', 'msp', 'client'],
    ['override on a product without a default', 'msp', null, 'msp'],
    ['null override falls through to the default', null, 'msp', 'msp'],
  ] as const)('resolves ownership: %s', async (_label, override, productDefault, expected) => {
    h.firsts.product_inventory_settings = { default_asset_type: 'unknown', default_asset_ownership: productDefault };
    await createAndLinkDeliveredAsset(database(), 'tenant-1', {
      unit: { unit_id: 'unit-1', serial_number: 'SERIAL-99' } as any,
      serviceId: 'service-1', serviceName: 'Laptop', clientId: 'client-1',
      assetOwnership: override,
    });
    expect(h.createAsset.mock.calls[0][0].ownership).toBe(expected);
  });

  it('carries the product manufacturer onto the created asset', async () => {
    await createAndLinkDeliveredAsset(database(), 'tenant-1', {
      unit: { unit_id: 'unit-1', serial_number: 'SERIAL-99' } as any,
      serviceId: 'service-1', serviceName: 'Laptop', clientId: 'client-1',
      manufacturer: ' Dell ',
    });
    expect(h.createAsset.mock.calls[0][0].manufacturer).toBe('Dell');
  });

  it('omits manufacturer when the product has none', async () => {
    await createAndLinkDeliveredAsset(database(), 'tenant-1', {
      unit: { unit_id: 'unit-1', serial_number: 'SERIAL-99' } as any,
      serviceId: 'service-1', serviceName: 'Laptop', clientId: 'client-1',
      manufacturer: null,
    });
    expect(h.createAsset.mock.calls[0][0].manufacturer).toBeUndefined();
  });

  it('routes the product Model default to the base row or the extension by asset type', async () => {
    h.firsts.product_inventory_settings = {
      default_asset_type: 'workstation',
      default_asset_metadata: { model: 'OptiPlex 7020' },
    };
    await createAndLinkDeliveredAsset(database(), 'tenant-1', {
      unit: { unit_id: 'unit-1', serial_number: 'SERIAL-99' } as any,
      serviceId: 'service-1', serviceName: 'Laptop', clientId: 'client-1',
    });
    // Workstation extensions have no model column, so it lands on the base request.
    expect(h.createAsset.mock.calls[0][0].model).toBe('OptiPlex 7020');
    expect(h.createAsset.mock.calls[0][0].workstation).not.toHaveProperty('model');

    h.firsts.product_inventory_settings = {
      default_asset_type: 'mobile_device',
      default_asset_metadata: { model: 'iPhone 17' },
    };
    await createAndLinkDeliveredAsset(database(), 'tenant-1', {
      unit: { unit_id: 'unit-2', serial_number: 'SERIAL-100' } as any,
      serviceId: 'service-1', serviceName: 'Phone', clientId: 'client-1',
    });
    const mobileReq = h.createAsset.mock.calls[1][0];
    expect(mobileReq.model).toBeUndefined();
    expect(mobileReq.mobile_device).toMatchObject({ model: 'iPhone 17' });
  });
});

describe('unwindDeliveredAsset', () => {
  const unwind = (parentType: 'ticket' | 'project', parentId: string) =>
    unwindDeliveredAsset(database() as any, 'tenant-1', { unitId: 'unit-1', parentType, parentId, materialId: 'material-1' });

  beforeEach(() => {
    h.updates = [];
    h.deletes = [];
    h.firsts = {};
    h.checkIn.mockReset();
  });

  it('checks in, through the engine, the open checkout this delivery opened — before retiring the asset', async () => {
    h.firsts.stock_units = { asset_id: 'asset-9' };
    h.firsts.stock_movements = { created_at: new Date('2026-11-01T10:00:00Z') };
    h.firsts.assets = { created_at: new Date('2026-11-01T10:00:01Z') };
    h.firsts.checkouts = { checkout_id: 'checkout-1' };
    h.checkIn.mockImplementation(async () => { expect(h.updates).toHaveLength(0); });
    await unwind('ticket', 'ticket-1');
    expect(h.checkIn).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'tenant-1', 'checkout-1', expect.any(Object));
    expect(h.updates).toHaveLength(2);
  });

  it('checks in nothing when this delivery opened no checkout', async () => {
    h.firsts.stock_units = { asset_id: 'asset-9' };
    h.firsts.stock_movements = { created_at: new Date('2026-11-01T10:00:00Z') };
    h.firsts.assets = { created_at: new Date('2026-10-01T10:00:00Z') };
    await unwind('ticket', 'ticket-1');
    expect(h.checkIn).not.toHaveBeenCalled();
  });

  it('is a no-op when the unit never produced an asset', async () => {
    h.firsts.stock_units = { asset_id: null };
    await unwind('ticket', 'ticket-1');
    expect(h.deletes).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
  });

  it('retires and unlinks the asset this delivery created so re-adding does not duplicate it', async () => {
    h.firsts.stock_units = { asset_id: 'asset-9' };
    h.firsts.stock_movements = { created_at: new Date('2026-11-01T10:00:00Z') };
    h.firsts.assets = { created_at: new Date('2026-11-01T10:00:01Z') };
    await unwind('project', 'project-1');
    expect(h.deletes).toEqual([
      { table: 'asset_associations', where: { asset_id: 'asset-9', entity_id: 'project-1', entity_type: 'project' } },
    ]);
    expect(h.updates).toEqual([
      { table: 'assets', values: expect.objectContaining({ status: 'retired', stock_unit_id: null }) },
      { table: 'stock_units', values: expect.objectContaining({ asset_id: null }) },
    ]);
  });

  it('only detaches an asset that predates the delivery', async () => {
    h.firsts.stock_units = { asset_id: 'asset-9' };
    h.firsts.stock_movements = { created_at: new Date('2026-11-01T10:00:00Z') };
    h.firsts.assets = { created_at: new Date('2026-10-01T10:00:00Z') };
    await unwind('ticket', 'ticket-1');
    expect(h.deletes).toHaveLength(1);
    expect(h.updates).toHaveLength(0);
  });

  it('leaves an asset that no longer points at the unit active', async () => {
    h.firsts.stock_units = { asset_id: 'asset-9' };
    h.firsts.stock_movements = { created_at: new Date('2026-11-01T10:00:00Z') };
    await unwind('ticket', 'ticket-1');
    expect(h.deletes).toHaveLength(1);
    expect(h.updates).toHaveLength(0);
  });
});
