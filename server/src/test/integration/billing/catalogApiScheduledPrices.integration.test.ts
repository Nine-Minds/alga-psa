import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { setupCommonMocks } from '../../../../test-utils/testMocks';
import { ServiceCatalogService } from '@/lib/api/services/ServiceCatalogService';
import { ProductCatalogService } from '@/lib/api/services/ProductCatalogService';

/**
 * Round-3 coverage: the REST catalog reads must not hand a caller a
 * not-yet-effective price. `service_prices` is effective-dated, so a bare
 * `.where(service_id).select('*')` returns the scheduled row too; these paths
 * split `prices` (current) from `scheduled_prices` (future).
 */

let db: Knex;
let tenantId: string;
let userId: string;

// The action/read split is relative to the real clock, so schedule far enough
// ahead that the future row is genuinely future.
const FUTURE_EFFECTIVE = (() => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1))
    .toISOString()
    .slice(0, 10);
})();

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    requireTenantId: vi.fn(async () => tenantId),
  };
});

const HOOK_TIMEOUT = 300_000;

function table(name: string) {
  return tenantDb(db, tenantId).table(name);
}

async function seedCatalogEntry(options: {
  itemKind: 'service' | 'product';
  serviceName: string;
}): Promise<string> {
  const serviceTypeId = uuidv4();
  await table('service_types').insert({
    id: serviceTypeId,
    tenant: tenantId,
    name: `${options.serviceName} type`,
  });

  const serviceId = uuidv4();
  await table('service_catalog').insert({
    service_id: serviceId,
    tenant: tenantId,
    service_name: options.serviceName,
    billing_method: options.itemKind === 'product' ? 'usage' : 'fixed',
    custom_service_type_id: serviceTypeId,
    default_rate: 10000,
    unit_of_measure: 'each',
    item_kind: options.itemKind,
    is_active: true,
  });

  await table('service_prices').insert([
    {
      price_id: uuidv4(),
      tenant: tenantId,
      service_id: serviceId,
      currency_code: 'USD',
      rate: 10000,
      effective_date: '1970-01-01',
    },
    {
      price_id: uuidv4(),
      tenant: tenantId,
      service_id: serviceId,
      currency_code: 'USD',
      rate: 12000,
      effective_date: FUTURE_EFFECTIVE,
    },
  ]);

  return serviceId;
}

function serviceFor<T>(Ctor: new () => T): T {
  const service = new Ctor();
  vi.spyOn(service as { getKnex: () => Promise<unknown> }, 'getKnex')
    .mockResolvedValue({ knex: db, tenant: tenantId });
  return service;
}

describe('catalog API reads split current from scheduled prices', () => {
  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName: 'test_db_catalog_api' });

    tenantId = uuidv4();
    await tenantDb(db, tenantId)
      .unscoped('tenants', 'test fixture creates tenant rows')
      .insert({
        tenant: tenantId,
        client_name: 'Catalog API Fixture',
        email: `catalog-api-${tenantId.slice(0, 8)}@example.test`,
        created_at: db.fn.now(),
        updated_at: db.fn.now(),
      });

    userId = uuidv4();
    setupCommonMocks({ tenantId, userId, permissionCheck: () => true });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy();
  }, HOOK_TIMEOUT);

  it('ServiceCatalogService.getById returns current in prices and future in scheduled_prices', async () => {
    const serviceId = await seedCatalogEntry({ itemKind: 'service', serviceName: 'API Service' });
    const service = serviceFor(ServiceCatalogService);

    const result = await service.getById(serviceId, { tenant: tenantId, userId } as never);

    expect(result).not.toBeNull();
    expect(result!.prices).toHaveLength(1);
    expect(Number(result!.prices![0].rate)).toBe(10000);
    expect(result!.scheduled_prices).toHaveLength(1);
    expect(Number(result!.scheduled_prices![0].rate)).toBe(12000);
  }, HOOK_TIMEOUT);

  it('ServiceCatalogService.list returns only the current price as prices', async () => {
    const serviceId = await seedCatalogEntry({ itemKind: 'service', serviceName: 'API List Service' });
    const service = serviceFor(ServiceCatalogService);

    const result = await service.list(
      { filters: {}, page: 1, limit: 25 },
      { tenant: tenantId, userId } as never,
    );

    const row = (result.data as Array<{ service_id: string; prices?: unknown[]; scheduled_prices?: unknown[] }>)
      .find((entry) => entry.service_id === serviceId);
    expect(row).toBeDefined();
    expect(row!.prices).toHaveLength(1);
    expect(Number((row!.prices![0] as { rate: number }).rate)).toBe(10000);
    expect(row!.scheduled_prices).toHaveLength(1);
    expect(Number((row!.scheduled_prices![0] as { rate: number }).rate)).toBe(12000);
  }, HOOK_TIMEOUT);

  it('ProductCatalogService.getById splits prices for a product', async () => {
    const productId = await seedCatalogEntry({ itemKind: 'product', serviceName: 'API Product' });
    const productService = serviceFor(ProductCatalogService);

    const result = await productService.getById(productId, { tenant: tenantId, userId } as never);

    expect(result).not.toBeNull();
    expect(result!.prices).toHaveLength(1);
    expect(Number(result!.prices![0].rate)).toBe(10000);
    expect(result!.scheduled_prices).toHaveLength(1);
    expect(Number(result!.scheduled_prices![0].rate)).toBe(12000);
  }, HOOK_TIMEOUT);

  it('persists scheduled currency order from the complete submitted list on updates and repeat saves', async () => {
    const productId = await seedCatalogEntry({ itemKind: 'product', serviceName: 'Scheduled order product' });
    const service = serviceFor(ProductCatalogService);
    const save = () => service.update(productId, { scheduled_prices: [
      { currency_code: 'USD', rate: 12300, effective_date: FUTURE_EFFECTIVE },
      { currency_code: 'CAD', rate: 14500, effective_date: FUTURE_EFFECTIVE },
    ] } as never, { tenant: tenantId, userId } as never);

    await save();
    const readOrder = async () => table('service_prices').where({ tenant: tenantId, service_id: productId, effective_date: FUTURE_EFFECTIVE }).orderBy('display_order').select('currency_code', 'display_order');
    const first = await readOrder();
    expect(first.map((row: any) => [row.currency_code, Number(row.display_order)])).toEqual([['USD', 0], ['CAD', 1]]);
    expect(first.filter((row: any) => Number(row.display_order) === 0).map((row: any) => row.currency_code)).toEqual(['USD']);

    await save();
    const second = await readOrder();
    expect(second.map((row: any) => [row.currency_code, Number(row.display_order)])).toEqual([['USD', 0], ['CAD', 1]]);
  }, HOOK_TIMEOUT);

  it('direct getById activates due priced creations before any list request', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const existingBook = await table('catalog_price_books').where({ tenant: tenantId, effective_date: today }).first('price_book_id');
    const bookId = existingBook?.price_book_id ?? uuidv4();
    if (!existingBook) await table('catalog_price_books').insert({
      tenant: tenantId, price_book_id: bookId, name: `Due book ${bookId.slice(0, 8)}`,
      effective_date: today, status: 'scheduled',
    });
    for (const itemKind of ['service', 'product'] as const) {
      const id = await seedCatalogEntry({ itemKind, serviceName: `Due ${itemKind}` });
      await table('service_catalog').where({ service_id: id }).update({
        is_active: false,
        available_from_price_book_id: bookId,
        available_from: today,
        available_requested_active: true,
      });
      const service = itemKind === 'service' ? serviceFor(ServiceCatalogService) : serviceFor(ProductCatalogService);
      const result = await service.getById(id, { tenant: tenantId, userId } as never);
      expect(result).toMatchObject({ service_id: id, is_active: true, available_from: null, available_from_price_book_id: null });
    }
  }, HOOK_TIMEOUT);

  it('direct product read returns the newly effective primary rate in default_rate on the first request', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const existingBook = await table('catalog_price_books').where({ tenant: tenantId, effective_date: today }).first('price_book_id');
    const bookId = existingBook?.price_book_id ?? uuidv4();
    if (!existingBook) await table('catalog_price_books').insert({
      tenant: tenantId, price_book_id: bookId, name: `Primary book ${bookId.slice(0, 8)}`,
      effective_date: today, status: 'scheduled',
    });
    const productId = await seedCatalogEntry({ itemKind: 'product', serviceName: 'Newly effective product' });
    await table('service_catalog').where({ service_id: productId }).update({
      default_rate: 0, is_active: false, available_from_price_book_id: bookId,
      available_from: today, available_requested_active: true,
    });
    await table('service_prices').insert({
      price_id: uuidv4(), tenant: tenantId, service_id: productId, currency_code: 'USD',
      rate: 1875, effective_date: today, display_order: 0, price_book_id: bookId,
    });

    // This is the first read after the effective date; no list call warms a cache.
    const result = await serviceFor(ProductCatalogService).getById(productId, { tenant: tenantId, userId } as never);
    expect(result).toMatchObject({ service_id: productId, is_active: true, default_rate: 1875 });
    expect(result!.prices?.some((price: any) => price.currency_code === 'USD' && Number(price.rate) === 1875)).toBe(true);
    const persisted = await table('service_catalog').where({ service_id: productId }).first('default_rate');
    expect(Number(persisted.default_rate)).toBe(1875);
  }, HOOK_TIMEOUT);

  it('activates future products and refreshes stored mirrors before sorting the first product list', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const existingBook = await table('catalog_price_books').where({ tenant: tenantId, effective_date: today }).first('price_book_id');
    const bookId = existingBook?.price_book_id ?? uuidv4();
    if (!existingBook) await table('catalog_price_books').insert({
      tenant: tenantId, price_book_id: bookId, name: `Sorted due book ${bookId.slice(0, 8)}`,
      effective_date: today, status: 'scheduled',
    });
    const higherRateId = await seedCatalogEntry({ itemKind: 'product', serviceName: 'Due higher-rate product' });
    const lowerRateId = await seedCatalogEntry({ itemKind: 'product', serviceName: 'Due lower-rate product' });
    await table('service_catalog').where({ service_id: higherRateId }).update({
      default_rate: 0, is_active: false, available_from_price_book_id: bookId,
      available_from: today, available_requested_active: true,
    });
    await table('service_catalog').where({ service_id: lowerRateId }).update({
      default_rate: 5000, is_active: false, available_from_price_book_id: bookId,
      available_from: today, available_requested_active: true,
    });
    await table('service_prices').insert([
      { price_id: uuidv4(), tenant: tenantId, service_id: higherRateId, currency_code: 'USD', rate: 2800, effective_date: today, display_order: 0, price_book_id: bookId },
      { price_id: uuidv4(), tenant: tenantId, service_id: lowerRateId, currency_code: 'USD', rate: 1200, effective_date: today, display_order: 0, price_book_id: bookId },
    ]);

    const result = await serviceFor(ProductCatalogService).list({ sort: 'default_rate', order: 'asc', page: 1, limit: 25 }, { tenant: tenantId, userId } as never);
    const dueProducts = result.data.filter((row: any) => [higherRateId, lowerRateId].includes(row.service_id));
    expect(dueProducts.map((row: any) => [row.service_id, Number(row.default_rate)])).toEqual([
      [lowerRateId, 1200], [higherRateId, 2800],
    ]);
    const stored = await table('service_catalog').whereIn('service_id', [higherRateId, lowerRateId]).select('service_id', 'default_rate', 'is_active');
    expect(stored.map((row: any) => [row.service_id, Number(row.default_rate), row.is_active]).sort((a: any, b: any) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      [higherRateId, 2800, true], [lowerRateId, 1200, true],
    ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  }, HOOK_TIMEOUT);
});
