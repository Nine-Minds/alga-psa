import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';

const testState = vi.hoisted(() => ({
  trx: null as any,
  tenant: '',
  userId: '',
  grants: null as Set<string> | null,
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createTenantKnex: vi.fn(async () => ({ knex: testState.trx, tenant: testState.tenant })),
  withTransaction: vi.fn(async (_db: unknown, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
    callback(testState.trx),
  ),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) =>
    fn({ user_id: testState.userId, tenant: testState.tenant }, { tenant: testState.tenant }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_u: unknown, resource: string, action: string) =>
    testState.grants === null || testState.grants.has(`${resource}:${action}`),
  ),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import {
  createStockLocation,
  getStockLocation,
  listStockLocations,
  updateStockLocation,
} from './stockLocationActions';
import {
  enableInventory,
  getProductInventorySettings,
  updateInventorySettings,
} from './productInventorySettingsActions';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();

let knex: Knex;
let otherTenant: string;
let otherTenantClientId: string;
let clientId: string;
let secondClientId: string;
let serviceTypeId: string;

beforeAll(async () => {
  knex = knexLib({
    client: 'pg',
    connection: databaseConnection,
    pool: { min: 1, max: 2 },
  });
  testState.tenant = await createInventoryTestTenant(knex);
  otherTenant = await createInventoryTestTenant(knex);

  const user = await knex('users').where({ tenant: testState.tenant }).first('user_id');
  testState.userId = user.user_id;
  clientId = (await knex('clients').where({ tenant: testState.tenant }).first('client_id')).client_id;
  otherTenantClientId = (await knex('clients').where({ tenant: otherTenant }).first('client_id')).client_id;
  serviceTypeId = (await knex('service_types').where({ tenant: testState.tenant }).first('id')).id;

  secondClientId = randomUUID();
  await knex('clients').insert({
    tenant: testState.tenant,
    client_id: secondClientId,
    client_name: 'Second Inventory Client',
    billing_cycle: 'monthly',
    billing_email: `second-${testState.tenant}@example.invalid`,
  });
});

beforeEach(async () => {
  testState.grants = null;
  testState.trx = await knex.transaction();
});

afterEach(async () => {
  await testState.trx?.rollback();
  testState.trx = null;
});

afterAll(async () => {
  await knex?.destroy();
});

async function insertProduct(name: string): Promise<string> {
  const serviceId = randomUUID();
  await testState.trx('service_catalog').insert({
    tenant: testState.tenant,
    service_id: serviceId,
    service_name: name,
    description: '',
    custom_service_type_id: serviceTypeId,
    billing_method: 'usage',
    default_rate: 2500,
    unit_of_measure: 'each',
    item_kind: 'product',
    is_active: true,
    sku: `SKU-${serviceId.slice(0, 8)}`,
    cost: 1000,
    cost_currency: 'USD',
  });
  return serviceId;
}

describe('stockLocationActions client_site invariants & queries (F054, real DB)', () => {
  it('creates a client_site location bound to a tenant client and hydrates client_name in queries', async () => {
    const created = await createStockLocation({
      name: 'Acme Spare Closet',
      location_type: 'client_site',
      client_id: clientId,
    });
    expect('location_id' in created).toBe(true);
    if (!('location_id' in created)) return;

    expect(created.location_type).toBe('client_site');
    expect(created.client_id).toBe(clientId);
    expect(created.client_name).toBe('Inventory customer');
    expect(created.is_default).toBe(false);

    const fetched = await getStockLocation(created.location_id);
    expect(fetched && 'location_id' in fetched && fetched.client_name).toBe('Inventory customer');

    const listedPlain = await listStockLocations({ includeInactive: false, includeStock: false });
    expect(Array.isArray(listedPlain)).toBe(true);
    if (Array.isArray(listedPlain)) {
      const match = listedPlain.find((l) => l.location_id === created.location_id);
      expect(match?.client_name).toBe('Inventory customer');
    }

    const listedWithStock = await listStockLocations({ includeInactive: true, includeStock: true });
    expect(Array.isArray(listedWithStock)).toBe(true);
    if (Array.isArray(listedWithStock)) {
      const match = listedWithStock.find((l) => l.location_id === created.location_id);
      expect(match?.client_name).toBe('Inventory customer');
    }
  });

  it('rejects missing client_id, cross-tenant client_id, default client_site, and non-client_site with client_id', async () => {
    const missingClient = await createStockLocation({
      name: 'No Client Site',
      location_type: 'client_site',
    });
    expect(missingClient).toMatchObject({
      messageKey: 'features/inventory:errors.stockLocations.clientRequired',
    });

    const crossTenant = await createStockLocation({
      name: 'Foreign Client Site',
      location_type: 'client_site',
      client_id: otherTenantClientId,
    });
    expect(crossTenant).toMatchObject({
      messageKey: 'features/inventory:errors.stockLocations.clientNotFound',
    });

    const defaultClientSite = await createStockLocation({
      name: 'Default Client Site',
      location_type: 'client_site',
      client_id: clientId,
      is_default: true,
    });
    expect(defaultClientSite).toMatchObject({
      messageKey: 'features/inventory:errors.stockLocations.clientSiteCannotBeDefault',
    });

    const warehouseWithClient = await createStockLocation({
      name: 'Bad Warehouse',
      location_type: 'warehouse',
      client_id: clientId,
    });
    expect(warehouseWithClient).toMatchObject({
      messageKey: 'features/inventory:errors.stockLocations.clientOnlyForClientSite',
    });
  });

  it('blocks changing client ownership when location holds stock, units, or open product checkouts', async () => {
    const created = await createStockLocation({
      name: 'Guarded Site',
      location_type: 'client_site',
      client_id: clientId,
    });
    expect('location_id' in created).toBe(true);
    if (!('location_id' in created)) return;

    // Disallow setting is_default on an existing client_site location
    const makeDefault = await updateStockLocation(created.location_id, { is_default: true });
    expect(makeDefault).toMatchObject({
      messageKey: 'features/inventory:errors.stockLocations.clientSiteCannotBeDefault',
    });

    const serviceId = await insertProduct('Keyboard Pool Item');
    await enableInventory(serviceId, { asset_role: 'accessory' });

    // 1) Stock on hand blocks changing client_id
    await testState.trx('stock_levels').insert({
      tenant: testState.tenant,
      service_id: serviceId,
      location_id: created.location_id,
      quantity_on_hand: 3,
      reserved_quantity: 0,
      held_quantity: 0,
    });

    const blockedByStock = await updateStockLocation(created.location_id, { client_id: secondClientId });
    expect(blockedByStock).toMatchObject({
      messageKey: 'features/inventory:errors.stockLocations.cannotChangeOwnershipWithStock',
    });

    // Clear stock, add open product checkout -> blocks switching to warehouse
    await testState.trx('stock_levels')
      .where({ tenant: testState.tenant, location_id: created.location_id, service_id: serviceId })
      .update({ quantity_on_hand: 0 });

    const checkoutId = randomUUID();
    await testState.trx('checkouts').insert({
      tenant: testState.tenant,
      checkout_id: checkoutId,
      item_kind: 'product',
      item_id: serviceId,
      quantity: 1,
      holder_kind: 'client',
      holder_id: clientId,
      client_id: clientId,
      origin_stock_location_id: created.location_id,
      checked_out_at: new Date().toISOString(),
      source: 'manual',
      state: 'open',
      acceptance_state: 'not_required',
    });

    const blockedByCheckout = await updateStockLocation(created.location_id, {
      location_type: 'warehouse',
      client_id: null,
    });
    expect(blockedByCheckout).toMatchObject({
      messageKey: 'features/inventory:errors.stockLocations.cannotChangeOwnershipWithCheckouts',
    });

    // Close checkout -> now switching to warehouse succeeds and clears client_id
    await testState.trx('checkouts')
      .where({ tenant: testState.tenant, checkout_id: checkoutId })
      .update({ state: 'closed', checked_in_at: new Date().toISOString() });

    const switched = await updateStockLocation(created.location_id, {
      location_type: 'warehouse',
      client_id: null,
    });
    expect('location_id' in switched).toBe(true);
    if ('location_id' in switched) {
      expect(switched.location_type).toBe('warehouse');
      expect(switched.client_id).toBeNull();
      expect(switched.client_name).toBeNull();
    }
  });
});

describe('productInventorySettingsActions asset_role persistence & validation (F054, real DB)', () => {
  it('defaults asset_role to none, persists on enableInventory and updateInventorySettings, and rejects invalid roles', async () => {
    const prodA = await insertProduct('Default Role Product');
    const enabledDefault = await enableInventory(prodA);
    expect('service_id' in enabledDefault && enabledDefault.asset_role).toBe('none');

    // Re-enabling with asset_role merges the new role
    const merged = await enableInventory(prodA, { asset_role: 'accessory' });
    expect('service_id' in merged && merged.asset_role).toBe('accessory');

    // Updating asset_role persists
    const updated = await updateInventorySettings(prodA, { asset_role: 'component' });
    expect('service_id' in updated && updated.asset_role).toBe('component');

    const loaded = await getProductInventorySettings(prodA);
    expect(loaded && 'service_id' in loaded && loaded.asset_role).toBe('component');

    // Invalid asset_role is rejected cleanly
    const badEnable = await enableInventory(prodA, { asset_role: 'invalid' as any });
    expect(badEnable).toMatchObject({
      messageKey: 'features/inventory:errors.productSettings.invalidAssetRole',
    });

    const badUpdate = await updateInventorySettings(prodA, { asset_role: 'license' as any });
    expect(badUpdate).toMatchObject({
      messageKey: 'features/inventory:errors.productSettings.invalidAssetRole',
    });
  });
});
