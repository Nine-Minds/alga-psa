import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';
import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';

const testState = vi.hoisted(() => ({
  trx: null as any,
  tenant: '',
  userId: '',
  grants: null as Set<string> | null,
  readableAssetIds: null as Set<string> | null,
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

vi.mock('@alga-psa/authorization/assetReadAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/assetReadAuthorization')>();
  return {
    ...actual,
    loadReadableAssetById: vi.fn(async (trx: any, tenant: string, _user: any, assetId: string) => {
      if (testState.readableAssetIds !== null && !testState.readableAssetIds.has(assetId)) {
        return null;
      }
      const row = await trx('assets').where({ tenant, asset_id: assetId }).first();
      return row ?? null;
    }),
  };
});

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { checkOutClientStockProduct, getClientStockPools } from './clientStockPoolActions';
import { createStockLocation } from './stockLocationActions';
import { enableInventory } from './productInventorySettingsActions';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();

let knex: Knex;
let clientId: string;
let otherClientId: string;
let contactId: string;
let assetId: string;
let mspLocationId: string;
let serviceTypeId: string;

beforeAll(async () => {
  knex = knexLib({
    client: 'pg',
    connection: databaseConnection,
    pool: { min: 1, max: 2 },
  });
  testState.tenant = await createInventoryTestTenant(knex);

  const user = await knex('users').where({ tenant: testState.tenant }).first('user_id');
  testState.userId = user.user_id;
  clientId = (await knex('clients').where({ tenant: testState.tenant }).first('client_id')).client_id;
  mspLocationId = (await knex('stock_locations').where({ tenant: testState.tenant }).first('location_id')).location_id;
  serviceTypeId = (await knex('service_types').where({ tenant: testState.tenant }).first('id')).id;

  otherClientId = randomUUID();
  await knex('clients').insert({
    tenant: testState.tenant,
    client_id: otherClientId,
    client_name: 'Other Client Co',
    billing_cycle: 'monthly',
    billing_email: `other-${testState.tenant}@example.invalid`,
  });

  contactId = randomUUID();
  await knex('contacts').insert({
    tenant: testState.tenant,
    contact_name_id: contactId,
    client_id: clientId,
    full_name: 'Jane Pool Contact',
    email: `jane-${testState.tenant}@example.invalid`,
    contact_kind: 'person',
  });

  assetId = randomUUID();
  await insertTestAssets(knex, [
    {
      tenant: testState.tenant,
      asset_id: assetId,
      client_id: clientId,
      name: 'Client Server 01',
      asset_type: 'server',
      asset_tag: `SRV-${assetId.slice(0, 6)}`,
      status: 'active',
    },
  ]);
});

beforeEach(async () => {
  testState.grants = null;
  testState.readableAssetIds = null;
  testState.trx = await knex.transaction();
});

afterEach(async () => {
  await testState.trx?.rollback();
  testState.trx = null;
});

afterAll(async () => {
  await knex?.destroy();
});

async function seedPoolProduct(
  locationId: string,
  name: string,
  role: 'accessory' | 'consumable' | 'component',
  qty: number,
): Promise<string> {
  const serviceId = randomUUID();
  await testState.trx('service_catalog').insert({
    tenant: testState.tenant,
    service_id: serviceId,
    service_name: name,
    description: '',
    custom_service_type_id: serviceTypeId,
    billing_method: 'usage',
    default_rate: 1500,
    unit_of_measure: 'each',
    item_kind: 'product',
    is_active: true,
    sku: `SKU-${serviceId.slice(0, 6)}`,
    cost: 800,
    cost_currency: 'USD',
  });
  await enableInventory(serviceId, { asset_role: role });
  await testState.trx('stock_levels').insert({
    tenant: testState.tenant,
    service_id: serviceId,
    location_id: locationId,
    quantity_on_hand: qty,
    reserved_quantity: 0,
    held_quantity: 0,
  });
  return serviceId;
}

describe('clientStockPoolActions (F059, real DB)', () => {
  it('tracks on-hand and checked-out counts across accessory checkout, consumable issue, and component install', async () => {
    const loc = await createStockLocation({
      name: 'Client Spare Closet',
      location_type: 'client_site',
      client_id: clientId,
    });
    expect('location_id' in loc).toBe(true);
    if (!('location_id' in loc)) return;

    const accId = await seedPoolProduct(loc.location_id, 'USB-C Keyboard', 'accessory', 5);
    const conId = await seedPoolProduct(loc.location_id, 'Black Toner', 'consumable', 4);
    const compId = await seedPoolProduct(loc.location_id, '16GB RAM Stick', 'component', 2);

    const before = await getClientStockPools(clientId);
    expect('items' in before).toBe(true);
    if (!('items' in before)) return;
    expect(before.clientName).toBe('Inventory customer');
    expect(before.locationCount).toBe(1);
    expect(before.items).toHaveLength(3);

    // 1) Check out 2 accessories to a contact
    const accRes = await checkOutClientStockProduct({
      clientId,
      serviceId: accId,
      stockLocationId: loc.location_id,
      quantity: 2,
      holder: { kind: 'contact', id: contactId },
      expectedCheckinAt: '2026-12-31',
      note: 'New hire kit',
    });
    expect('checkout' in accRes).toBe(true);

    // 2) Issue 1 consumable to the client
    const conRes = await checkOutClientStockProduct({
      clientId,
      serviceId: conId,
      stockLocationId: loc.location_id,
      quantity: 1,
      holder: { kind: 'client', id: clientId },
    });
    expect('checkout' in conRes).toBe(true);
    if ('checkout' in conRes) {
      expect(conRes.checkout.state).toBe('closed');
    }

    // 3) Install ALL 2 components into the client's server (on-hand drops to 0, still appears!)
    const compRes = await checkOutClientStockProduct({
      clientId,
      serviceId: compId,
      stockLocationId: loc.location_id,
      quantity: 2,
      holder: { kind: 'asset', id: assetId },
      note: 'RAM upgrade',
    });
    expect('checkout' in compRes).toBe(true);

    const after = await getClientStockPools(clientId);
    expect('items' in after).toBe(true);
    if (!('items' in after)) return;

    const accPool = after.items.find((i) => i.service_id === accId)!;
    expect(accPool).toMatchObject({ quantity_on_hand: 3, available: 3, checked_out: 2 });

    const conPool = after.items.find((i) => i.service_id === conId)!;
    expect(conPool).toMatchObject({ quantity_on_hand: 3, available: 3, checked_out: 0 });

    const compPool = after.items.find((i) => i.service_id === compId)!;
    expect(compPool).toMatchObject({ quantity_on_hand: 0, available: 0, checked_out: 2 });
  });

  it('rejects cross-client and MSP stock locations cleanly and enforces permissions', async () => {
    const otherLoc = await createStockLocation({
      name: 'Other Client Closet',
      location_type: 'client_site',
      client_id: otherClientId,
    });
    expect('location_id' in otherLoc).toBe(true);
    if (!('location_id' in otherLoc)) return;

    const accId = await seedPoolProduct(otherLoc.location_id, 'Other Client Mouse', 'accessory', 3);

    // Cross-client stock location rejected
    const crossClientErr = await checkOutClientStockProduct({
      clientId,
      serviceId: accId,
      stockLocationId: otherLoc.location_id,
      quantity: 1,
      holder: { kind: 'contact', id: contactId },
    });
    expect(crossClientErr).toMatchObject({
      messageKey: 'features/inventory:errors.stockPools.invalidStockLocation',
    });

    // MSP stock location rejected for client stock pool action
    const mspLocErr = await checkOutClientStockProduct({
      clientId,
      serviceId: accId,
      stockLocationId: mspLocationId,
      quantity: 1,
      holder: { kind: 'contact', id: contactId },
    });
    expect(mspLocErr).toMatchObject({
      messageKey: 'features/inventory:errors.stockPools.invalidStockLocation',
    });

    // Permission checks: inventory:read denied
    testState.grants = new Set([]);
    const readDenied = await getClientStockPools(clientId);
    expect(readDenied).toMatchObject({ permissionError: expect.stringContaining('inventory read') });

    // Permission checks: inventory:update denied
    testState.grants = new Set(['inventory:read']);
    const updateDenied = await checkOutClientStockProduct({
      clientId,
      serviceId: accId,
      stockLocationId: otherLoc.location_id,
      quantity: 1,
      holder: { kind: 'contact', id: contactId },
    });
    expect(updateDenied).toMatchObject({ permissionError: expect.stringContaining('inventory update') });

    // Permission checks: asset:read denied for component install
    testState.grants = new Set(['inventory:read', 'inventory:update']);
    const assetReadDenied = await checkOutClientStockProduct({
      clientId,
      serviceId: accId,
      stockLocationId: otherLoc.location_id,
      quantity: 1,
      holder: { kind: 'asset', id: assetId },
    });
    expect(assetReadDenied).toMatchObject({ permissionError: expect.stringContaining('asset read') });
  });
});
