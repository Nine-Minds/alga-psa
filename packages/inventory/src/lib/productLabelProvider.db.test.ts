/**
 * Real DB: the catalog product label view-model provider and its print context.
 *
 * What matters here is the authorization boundary and the "same null for everything" rule: a missing
 * product, a service row that is not a product, another tenant's product and a caller with neither
 * `service:read` nor `inventory:read` are all indistinguishable.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';

const holder: { knex: Knex; tenant: string; grants: Set<string> | null } = { knex: undefined as never, tenant: '', grants: null };

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: async (_u: unknown, resource: string, action: string) =>
    holder.grants === null || holder.grants.has(`${resource}:${action}`),
}));
vi.mock('@alga-psa/db', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  createTenantKnex: async () => ({ knex: holder.knex, tenant: holder.tenant }),
  withTransaction: (db: Knex, fn: (trx: Knex.Transaction) => Promise<unknown>) => db.transaction(fn),
}));

import { productLabelViewModelProvider } from './productLabelViewModelProvider';
import { getProductLabelPrintParts } from './productLabelPrintContext';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../test-utils/inventoryTestDatabase';

let knex: Knex;
let USER: any;
let SERVICE_TYPE: string;
let LOCATION: string;
let CLIENT: string;
const BASE = 'https://psa.example.test';

const ctx = () => ({ tenant: holder.tenant, user: USER, baseUrl: BASE }) as any;

async function newProduct(
  over: {
    name: string;
    sku: string | null;
    barcode?: string | null;
    item_kind?: 'product' | 'service';
    tenant?: string;
    /** A `service_prices` row, the price a label actually shows. */
    price?: { rate: number; currency: string; display_order?: number };
  },
): Promise<string> {
  const tenant = over.tenant ?? holder.tenant;
  const serviceId = randomUUID();
  const typeId = over.tenant
    ? (await knex('service_types').where({ tenant }).first()).id
    : SERVICE_TYPE;
  await knex('service_catalog').insert({
    tenant,
    service_id: serviceId,
    service_name: over.name,
    item_kind: over.item_kind ?? 'product',
    billing_method: 'fixed',
    custom_service_type_id: typeId,
    default_rate: 18900,
    unit_of_measure: 'each',
    is_active: true,
    sku: over.sku,
    barcode: over.barcode ?? null,
    manufacturer: 'Ubiquiti',
    vendor: 'Pax8',
    product_category: 'Network hardware',
  });
  if (over.price) {
    await knex('service_prices').insert({
      tenant,
      price_id: randomUUID(),
      service_id: serviceId,
      currency_code: over.price.currency,
      rate: over.price.rate,
      effective_date: '2020-01-01',
      display_order: over.price.display_order ?? 0,
    });
  }
  return serviceId;
}

beforeAll(async () => {
  knex = knexLib({ client: 'pg', connection: getInventoryTestDatabaseConnection(), pool: { min: 1, max: 4 } });
  holder.knex = knex;
  holder.tenant = await createInventoryTestTenant(knex);
  SERVICE_TYPE = (await knex('service_types').where({ tenant: holder.tenant }).first()).id;
  LOCATION = (await knex('stock_locations').where({ tenant: holder.tenant }).first()).location_id;
  CLIENT = (await knex('clients').where({ tenant: holder.tenant }).first()).client_id;
  USER = { ...(await knex('users').where({ tenant: holder.tenant }).first()), tenant: holder.tenant };
});
beforeEach(() => { holder.grants = null; });
afterAll(async () => { await knex?.destroy(); });

describe('productLabelViewModelProvider', () => {
  it('builds the product label from the catalog row, keyed on the internal SKU', async () => {
    const serviceId = await newProduct({
      name: 'UniFi 6 Pro', sku: 'FTS-00064', barcode: '0810084691234',
      price: { rate: 18900, currency: 'USD' },
    });
    expect(productLabelViewModelProvider).toMatchObject({ entityType: 'product', labelClass: 'product-identity' });

    const [vm] = await productLabelViewModelProvider.getLabelViewModels(ctx(), [serviceId]);
    expect(vm).toMatchObject({
      labelClass: 'product-identity',
      entityType: 'product',
      recordId: serviceId,
      // The identity is the internal SKU, never the manufacturer GTIN.
      identifier: 'FTS-00064',
      code128Value: 'FTS-00064',
      title: 'UniFi 6 Pro',
      clientName: null,
      product: {
        sku: 'FTS-00064',
        manufacturerBarcode: '0810084691234',
        manufacturer: 'Ubiquiti',
        vendor: 'Pax8',
        categoryLabel: 'Network hardware',
        unitOfMeasure: 'each',
        // Resolved by the print context, not by the provider.
        storageLocation: null,
        forLine: null,
      },
    });
    expect(vm!.url).toBe(`${BASE}/msp/inventory/stock?productId=${serviceId}`);
    expect(vm!.product!.priceLine).toBe('USD 189.00');
  });

  it('shows the primary price only, however many currencies and historical rates a product has', async () => {
    const serviceId = await newProduct({ name: 'Multi-priced', sku: 'M-1', price: { rate: 10000, currency: 'USD', display_order: 0 } });
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    await knex('service_prices').insert([
      { tenant: holder.tenant, price_id: randomUUID(), service_id: serviceId, currency_code: 'EUR', rate: 9500, effective_date: '2020-01-01', display_order: 1 },
      // Not in effect yet: a label is a snapshot of today, never of a scheduled increase.
      { tenant: holder.tenant, price_id: randomUUID(), service_id: serviceId, currency_code: 'AUD', rate: 99900, effective_date: '2099-01-01', display_order: 0 },
      // A price rise that already took effect supersedes the 2020 row, exactly as the catalog reads it.
      { tenant: holder.tenant, price_id: randomUUID(), service_id: serviceId, currency_code: 'USD', rate: 12500, effective_date: yesterday, display_order: 0 },
    ]);
    const [vm] = await productLabelViewModelProvider.getLabelViewModels(ctx(), [serviceId]);
    expect(vm!.product!.priceLine).toBe('USD 125.00');
  });

  it('a product with no SKU still prints: no Code 128 value, the barcode or name as the identifier', async () => {
    const withBarcode = await newProduct({ name: 'Patch cable', sku: null, barcode: '0123456789012' });
    const bare = await newProduct({ name: 'Cable ties', sku: null });
    // No price row and no tenant default currency: a bare number says nothing, so no price prints.
    const [a, b] = await productLabelViewModelProvider.getLabelViewModels(ctx(), [withBarcode, bare]);
    expect(a).toMatchObject({ identifier: '0123456789012', code128Value: null });
    expect(b).toMatchObject({ identifier: 'Cable ties', code128Value: null });
    expect(b!.product!.priceLine).toBeNull();
  });

  it('a non-product catalog row, a missing id, another tenant and a denied caller are the same null', async () => {
    const product = await newProduct({ name: 'UniFi switch', sku: 'FTS-00070', price: { rate: 18900, currency: 'USD' } });
    const service = await newProduct({ name: 'Managed firewall', sku: 'SVC-01', item_kind: 'service' });
    const missing = randomUUID();
    const otherTenant = await createInventoryTestTenant(knex);
    const foreign = await newProduct({ name: 'Foreign product', sku: 'OTHER-1', tenant: otherTenant });

    expect(await productLabelViewModelProvider.getLabelViewModels(ctx(), [service])).toEqual([null]);
    expect(await productLabelViewModelProvider.getLabelViewModels(ctx(), [missing])).toEqual([null]);
    expect(await productLabelViewModelProvider.getLabelViewModels(ctx(), [foreign])).toEqual([null]);

    // Either grant opens it; neither hides it exactly as a missing row does. Only the commercial grant
    // (`service:read`) carries the price: a warehouse role with `inventory:read` prints the label without it.
    holder.grants = new Set(['service:read']);
    const commercial = (await productLabelViewModelProvider.getLabelViewModels(ctx(), [product]))[0];
    expect(commercial!.product!.priceLine).toBe('USD 189.00');
    holder.grants = new Set(['inventory:read']);
    const warehouse = (await productLabelViewModelProvider.getLabelViewModels(ctx(), [product]))[0];
    expect(warehouse).toMatchObject({ identifier: 'FTS-00070' });
    expect(warehouse!.product!.priceLine).toBeNull();
    holder.grants = new Set(['asset:read']);
    expect(await productLabelViewModelProvider.getLabelViewModels(ctx(), [product])).toEqual([null]);
    expect(await productLabelViewModelProvider.getLabelViewModels(ctx(), [product])).toEqual(
      await productLabelViewModelProvider.getLabelViewModels(ctx(), [missing]),
    );
  });

  it('returns one entry per requested id, in order, with nulls in place and duplicates repeated', async () => {
    const a = await newProduct({ name: 'Product A', sku: 'A-1' });
    const b = await newProduct({ name: 'Product B', sku: 'B-1' });
    const missing = randomUUID();
    const batch = await productLabelViewModelProvider.getLabelViewModels(ctx(), [b, missing, a, b]);
    expect(batch.map((x) => x?.identifier ?? null)).toEqual(['B-1', null, 'A-1', 'B-1']);
    expect(await productLabelViewModelProvider.getLabelViewModels(ctx(), [])).toEqual([]);
  });
});

describe('getProductLabelPrintParts', () => {
  it('uses the subject location, falls back to the product default, and names the sales order', async () => {
    const withDefault = await newProduct({ name: 'Default-located', sku: 'D-1' });
    const without = await newProduct({ name: 'Unlocated', sku: 'U-1' });
    await knex('product_inventory_settings').insert({
      tenant: holder.tenant, service_id: withDefault, track_stock: true, cost_currency: 'USD', default_location_id: LOCATION,
    });
    await knex('product_inventory_settings').insert({
      tenant: holder.tenant, service_id: without, track_stock: true, cost_currency: 'USD',
    });
    const soId = randomUUID();
    await knex('sales_orders').insert({
      tenant: holder.tenant, so_id: soId, so_number: 'SO-00042', client_id: CLIENT, status: 'confirmed',
      currency_code: 'USD', invoice_mode: 'manual', allocation_mode: 'soft',
    });

    const parts = await getProductLabelPrintParts(
      ctx(),
      [{ recordId: without, locationId: LOCATION }, { recordId: withDefault }, { recordId: without }],
      { salesOrderId: soId },
    );
    expect(parts).toEqual([
      { storageLocation: 'Test warehouse', forLine: 'Inventory customer · SO-00042' },
      { storageLocation: 'Test warehouse', forLine: 'Inventory customer · SO-00042' },
      { storageLocation: null, forLine: 'Inventory customer · SO-00042' },
    ]);
  });

  it('names the destination of a transfer, and nothing at all without inventory:read', async () => {
    const product = await newProduct({ name: 'Transferred', sku: 'T-1' });
    const transferId = randomUUID();
    await knex('stock_transfers').insert({
      tenant: holder.tenant, transfer_id: transferId, from_location_id: LOCATION, to_location_id: LOCATION, status: 'dispatched',
    });
    // The bare destination: the printed line reads "For Test warehouse", never "For To Test warehouse".
    expect(await getProductLabelPrintParts(ctx(), [{ recordId: product, locationId: LOCATION }], { transferId })).toEqual([
      { storageLocation: 'Test warehouse', forLine: 'Test warehouse' },
    ]);

    // A billing caller with only service:read prints the label without these inventory lines.
    holder.grants = new Set(['service:read']);
    expect(await getProductLabelPrintParts(ctx(), [{ recordId: product, locationId: LOCATION }], { transferId })).toEqual([
      { storageLocation: null, forLine: null },
    ]);
    holder.grants = null;
    expect(await getProductLabelPrintParts(ctx(), [], { transferId })).toEqual([]);
  });

  it('keeps the For line off a role that may not read the order or transfer it names', async () => {
    const product = await newProduct({ name: 'Warehoused', sku: 'W-1' });
    const soId = randomUUID();
    await knex('sales_orders').insert({
      tenant: holder.tenant, so_id: soId, so_number: 'SO-00043', client_id: CLIENT, status: 'confirmed',
      currency_code: 'USD', invoice_mode: 'manual', allocation_mode: 'soft',
    });
    const transferId = randomUUID();
    await knex('stock_transfers').insert({
      tenant: holder.tenant, transfer_id: transferId, from_location_id: LOCATION, to_location_id: LOCATION, status: 'dispatched',
    });

    // A warehouse role: stock is theirs to see, the order behind it is not.
    holder.grants = new Set(['inventory:read']);
    expect(await getProductLabelPrintParts(ctx(), [{ recordId: product, locationId: LOCATION }], { salesOrderId: soId })).toEqual([
      { storageLocation: 'Test warehouse', forLine: null },
    ]);
    expect(await getProductLabelPrintParts(ctx(), [{ recordId: product, locationId: LOCATION }], { transferId })).toEqual([
      { storageLocation: 'Test warehouse', forLine: null },
    ]);

    // The grant for that record alone brings its line back.
    holder.grants = new Set(['inventory:read', 'sales_order:read']);
    expect(await getProductLabelPrintParts(ctx(), [{ recordId: product }], { salesOrderId: soId })).toEqual([
      { storageLocation: null, forLine: 'Inventory customer · SO-00043' },
    ]);
    holder.grants = new Set(['inventory:read', 'stock_transfer:read']);
    expect(await getProductLabelPrintParts(ctx(), [{ recordId: product }], { transferId })).toEqual([
      { storageLocation: null, forLine: 'Test warehouse' },
    ]);
  });

  it('resolves no origin into no For line', async () => {
    const product = await newProduct({ name: 'Plain', sku: 'P-1' });
    expect(await getProductLabelPrintParts(ctx(), [{ recordId: product }])).toEqual([
      { storageLocation: null, forLine: null },
    ]);
  });
});
