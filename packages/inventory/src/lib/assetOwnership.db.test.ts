/**
 * S5 (plan pl-ceb990d9): delivered serialized units take their asset ownership from ONE rule in
 * createAndLinkDeliveredAsset — per-delivery override ?? product default ?? 'client' — whichever
 * entry point delivered them (T004 ticket material, T005 sales-order fulfilment).
 *
 * Real server DB, every case rolled back. The asset step normally runs after the outer commit, so
 * the ticket cases flush the registered after-commit hooks by hand; createAsset is wired to the real
 * createAssetInTransaction (tag numbering, extension rows) on the case's transaction because the
 * server action itself needs a request session.
 * Run from the repository root: node scripts/run-workspace-db-tests.mjs ../packages/inventory/src/lib/assetOwnership.db.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';

const testState = vi.hoisted(() => ({
  trx: null as any,
  tenant: '',
  user: { user_id: 'asset-ownership-test-user' },
  permissions: new Set<string>(),
  afterCommitHooks: [] as Array<(root: unknown) => unknown>,
}));

vi.mock('@alga-psa/db', async () => ({
  ...(await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db')),
  createTenantKnex: vi.fn(async () => ({ knex: testState.trx })),
  registerAfterCommitWithConnection: (_trx: unknown, hook: (root: unknown) => unknown) => { testState.afterCommitHooks.push(hook); },
  withTransaction: vi.fn(async (_db: unknown, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
    callback(testState.trx)),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) => fn(testState.user, { tenant: testState.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) =>
    testState.permissions.has(`${resource}:${action}`)),
}));
vi.mock('@alga-psa/assets/actions', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/assets/actions')>('@alga-psa/assets/actions');
  return {
    ...actual,
    createAsset: vi.fn(async (req: any) =>
      actual.createAssetInTransaction(testState.trx, testState.tenant, testState.user.user_id, req)),
  };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn(async () => undefined), publishNonCatalogWorkflowEvent: vi.fn(async () => undefined), publishStoredWorkflowEvent: vi.fn(async () => undefined), publishBuiltWorkflowPayload: vi.fn(async () => undefined), publishNonCatalogEventByName: vi.fn(async () => undefined), publishUnregisteredEventType: vi.fn(async () => undefined) }));
vi.mock('./inventoryEvents', async () => ({
  ...(await vi.importActual<typeof import('./inventoryEvents')>('./inventoryEvents')),
  publishInventoryEvent: vi.fn(async () => undefined),
}));

import { fulfillSalesOrderLine } from '../actions/fulfillmentActions';
import { recordStockMovement } from './movements';
import { addMaterial, listMaterials } from './materials';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();

let knex: Knex;
let TENANT: string;
let LOCATION: string;
let CLIENT: string;
let MSP_CLIENT: string;
let TICKET: string;
let TYPE_ID: string;
const trx = (): Knex.Transaction => testState.trx;

beforeAll(async () => {
  knex = knexLib({ client: 'pg', connection: databaseConnection, pool: { min: 1, max: 4 } });
  TENANT = await createInventoryTestTenant(knex);
  testState.tenant = TENANT;
  LOCATION = (await knex('stock_locations').where({ tenant: TENANT, is_default: true }).first()).location_id;
  CLIENT = (await knex('clients').where({ tenant: TENANT }).first()).client_id;
  MSP_CLIENT = randomUUID();
  await knex('clients').insert({
    tenant: TENANT,
    client_id: MSP_CLIENT,
    client_name: 'Inventory MSP Own Company',
    billing_cycle: 'monthly',
    billing_email: `msp-${TENANT}@example.invalid`,
  });
  await knex('tenant_companies').insert({
    tenant: TENANT,
    client_id: MSP_CLIENT,
    is_default: true,
  });
  TICKET = (await knex('tickets').where({ tenant: TENANT, client_id: CLIENT }).first()).ticket_id;
  TYPE_ID = (await knex('service_types').where({ tenant: TENANT }).first()).id;
  testState.user.user_id = (await knex('users').where({ tenant: TENANT }).first()).user_id;
});

beforeEach(async () => {
  testState.trx = await knex.transaction();
  testState.afterCommitHooks = [];
  testState.permissions = new Set(['sales_order:read', 'sales_order:update']);
});
afterEach(async () => {
  await testState.trx?.rollback();
  testState.trx = null;
});
afterAll(async () => { await knex?.destroy(); });

const SPEC_METADATA = { os_type: 'Windows', os_version: '11 Pro' };

/** A serialized, asset-creating workstation product with one in-stock unit costing $42.00. */
async function makeSerializedProduct(defaultOwnership: 'client' | 'msp' | null): Promise<{ serviceId: string; unitId: string; serial: string }> {
  const label = `vitest-s5-${randomUUID().slice(0, 8)}`;
  const [svc] = await trx()('service_catalog')
    .insert({ tenant: TENANT, service_name: `ZZ S5 ${label}`, sku: label, item_kind: 'product', billing_method: 'per_unit', default_rate: 150000, is_active: true, custom_service_type_id: TYPE_ID })
    .returning('service_id');
  await trx()('product_inventory_settings').insert({
    tenant: TENANT,
    service_id: svc.service_id,
    track_stock: true,
    is_serialized: true,
    creates_asset_on_delivery: true,
    default_asset_type: 'workstation',
    default_asset_metadata: JSON.stringify(SPEC_METADATA),
    default_asset_ownership: defaultOwnership,
    cost_currency: 'USD',
    default_location_id: LOCATION,
    average_cost: 4200,
  });
  const serial = `SN-${label}`;
  const [unit] = await trx()('stock_units')
    .insert({ tenant: TENANT, service_id: svc.service_id, serial_number: serial, status: 'in_stock', location_id: LOCATION, cost_currency: 'USD', unit_cost: 4200, received_at: new Date(Date.now() - 3600_000).toISOString() })
    .returning('unit_id');
  await recordStockMovement(trx(), TENANT, { movement_type: 'receipt', service_id: svc.service_id, quantity: 1, to_location_id: LOCATION, unit_id: unit.unit_id, unit_cost: 4200 });
  return { serviceId: svc.service_id, unitId: unit.unit_id, serial };
}

/** The asset linked to the unit, plus its workstation extension row. */
async function linkedAsset(unitId: string) {
  const unit = await trx()('stock_units').where({ tenant: TENANT, unit_id: unitId }).first();
  expect(unit.asset_id, 'delivery should have linked an asset to the unit').toBeTruthy();
  const asset = await trx()('assets').where({ tenant: TENANT, asset_id: unit.asset_id }).first();
  const workstation = await trx()('workstation_assets').where({ tenant: TENANT, asset_id: unit.asset_id }).first();
  return { unit, asset, workstation };
}

function expectDeliveredAsset({ unit, asset, workstation }: Awaited<ReturnType<typeof linkedAsset>>, unitId: string) {
  expect(asset.client_id).toBe(asset.ownership === 'msp' ? MSP_CLIENT : CLIENT);
  // No asset_tag was supplied: the shared tenant sequence assigned one.
  expect(typeof asset.asset_tag).toBe('string');
  expect(String(asset.asset_tag).length).toBeGreaterThan(0);
  // S1 default spec metadata seeded the extension row.
  expect(workstation).toMatchObject({ os_type: 'windows', os_version: '11 Pro' });
  // Unit <-> asset back-pointers.
  expect(unit.asset_id).toBe(asset.asset_id);
  expect(asset.stock_unit_id).toBe(unitId);
}

describe('T004: ticket material delivery resolves asset ownership', () => {
  async function deliverViaTicket(unitId: string, serviceId: string, assetOwnership?: 'client' | 'msp' | null) {
    await addMaterial(
      trx() as unknown as Knex,
      TENANT,
      {
        parent_type: 'ticket', parent_id: TICKET, client_id: CLIENT, service_id: serviceId,
        quantity: 1, rate: 150000, currency_code: 'USD', unit_id: unitId,
        ...(assetOwnership === undefined ? {} : { asset_ownership: assetOwnership }),
      },
      testState.user.user_id,
    );
    // The asset is created after the outer commit; the case never commits, so run those hooks now.
    for (const hook of testState.afterCommitHooks.splice(0)) await hook(trx());
    return linkedAsset(unitId);
  }

  async function expectTicketAssociation(assetId: string) {
    const assoc = await trx()('asset_associations').where({ tenant: TENANT, asset_id: assetId, entity_type: 'ticket', entity_id: TICKET }).first();
    expect(assoc).toBeTruthy();
  }

  it("(a) product default 'msp', no override -> msp", async () => {
    const { serviceId, unitId } = await makeSerializedProduct('msp');
    const delivered = await deliverViaTicket(unitId, serviceId);
    expect(delivered.asset.ownership).toBe('msp');
    expectDeliveredAsset(delivered, unitId);
    await expectTicketAssociation(delivered.asset.asset_id);
  });

  it("(b) explicit override wins over the product default ('msp' default, 'client' override)", async () => {
    const { serviceId, unitId } = await makeSerializedProduct('msp');
    const delivered = await deliverViaTicket(unitId, serviceId, 'client');
    expect(delivered.asset.ownership).toBe('client');
    expectDeliveredAsset(delivered, unitId);
    await expectTicketAssociation(delivered.asset.asset_id);
  });

  it("(b') an override also applies when the product has no default", async () => {
    const { serviceId, unitId } = await makeSerializedProduct(null);
    const delivered = await deliverViaTicket(unitId, serviceId, 'msp');
    expect(delivered.asset.ownership).toBe('msp');
    expectDeliveredAsset(delivered, unitId);
  });

  it("(c) nothing set -> client", async () => {
    const { serviceId, unitId } = await makeSerializedProduct(null);
    const delivered = await deliverViaTicket(unitId, serviceId);
    expect(delivered.asset.ownership).toBe('client');
    expectDeliveredAsset(delivered, unitId);
    await expectTicketAssociation(delivered.asset.asset_id);
  });
});

describe('T005: sales-order fulfilment resolves asset ownership and keeps unit COGS', () => {
  async function fulfilViaSalesOrder(serviceId: string, unitId: string, assetOwnership?: 'client' | 'msp' | null) {
    const soId = randomUUID();
    const soLineId = randomUUID();
    await trx()('sales_orders').insert({ tenant: TENANT, so_id: soId, so_number: `SO-S5-${randomUUID().slice(0, 8)}`, client_id: CLIENT, status: 'confirmed', currency_code: 'USD', invoice_mode: 'manual', allocation_mode: 'soft' });
    await trx()('sales_order_lines').insert({ tenant: TENANT, so_line_id: soLineId, so_id: soId, service_id: serviceId, quantity_ordered: 1, quantity_fulfilled: 0, quantity_invoiced: 0, unit_price: 150000, fulfillment_type: 'from_stock' });
    const result = await fulfillSalesOrderLine(soLineId, {
      unit_ids: [unitId],
      ...(assetOwnership === undefined ? {} : { asset_ownership: assetOwnership }),
    });
    expect(result).toMatchObject({ quantity_fulfilled: 1 });
    return { soId, ...(await linkedAsset(unitId)) };
  }

  async function expectUnitCogsPreserved(unitId: string, soId: string) {
    const movement = await trx()('stock_movements')
      .where({ tenant: TENANT, unit_id: unitId, movement_type: 'consume', source_doc_type: 'sales_order', source_doc_id: soId })
      .first();
    expect(Number(movement.cogs_cost)).toBe(4200);
  }

  it('relies on the product default when no override is given', async () => {
    const { serviceId, unitId } = await makeSerializedProduct('msp');
    const { soId, ...delivered } = await fulfilViaSalesOrder(serviceId, unitId);
    expect(delivered.asset.ownership).toBe('msp');
    expectDeliveredAsset(delivered, unitId);
    await expectUnitCogsPreserved(unitId, soId);
  });

  it('lets an explicit override win over the product default', async () => {
    const { serviceId, unitId } = await makeSerializedProduct('msp');
    const { soId, ...delivered } = await fulfilViaSalesOrder(serviceId, unitId, 'client');
    expect(delivered.asset.ownership).toBe('client');
    expectDeliveredAsset(delivered, unitId);
    await expectUnitCogsPreserved(unitId, soId);
  });
});

// S6 (plan pl-ceb990d9): the ticket-materials REST read goes through listMaterials('ticket'), which
// projects the delivered asset's ownership (material -> consume movement -> unit -> asset) and the
// covering contract's name.
describe('S6: listMaterials(ticket) projects asset_ownership and contract_name', () => {
  async function deliverSerialized(ownership: 'client' | 'msp') {
    const { serviceId, unitId } = await makeSerializedProduct(null);
    const material = await addMaterial(
      trx() as unknown as Knex,
      TENANT,
      {
        parent_type: 'ticket', parent_id: TICKET, client_id: CLIENT, service_id: serviceId,
        quantity: 1, rate: 150000, currency_code: 'USD', unit_id: unitId, asset_ownership: ownership,
      },
      testState.user.user_id,
    ) as { ticket_material_id: string };
    // The asset is created after the outer commit; the case never commits, so run those hooks now.
    for (const hook of testState.afterCommitHooks.splice(0)) await hook(trx());
    return material.ticket_material_id;
  }

  const rowFor = async (materialId: string) =>
    (await listMaterials(trx() as unknown as Knex, TENANT, 'ticket', TICKET))
      .find((row) => 'ticket_material_id' in row && row.ticket_material_id === materialId) as any;

  it.each(['msp', 'client'] as const)("a delivered serialized unit with a linked asset reads asset_ownership '%s'", async (ownership) => {
    const row = await rowFor(await deliverSerialized(ownership));
    expect(row.asset_ownership).toBe(ownership);
    expect(row).toMatchObject({ is_serialized: true, quantity_locked: true, billing_mode: 'billable', contract_name: null });
  });

  it('reads asset_ownership null before the asset is created (the POST-response case)', async () => {
    const { serviceId, unitId } = await makeSerializedProduct(null);
    const material = await addMaterial(
      trx() as unknown as Knex, TENANT,
      { parent_type: 'ticket', parent_id: TICKET, client_id: CLIENT, service_id: serviceId, quantity: 1, rate: 150000, currency_code: 'USD', unit_id: unitId, asset_ownership: 'msp' },
      testState.user.user_id,
    ) as { ticket_material_id: string };
    expect((await rowFor(material.ticket_material_id)).asset_ownership).toBeNull();
    for (const hook of testState.afterCommitHooks.splice(0)) await hook(trx());
    expect((await rowFor(material.ticket_material_id)).asset_ownership).toBe('msp');
  });

  it('reads asset_ownership null for a non-serialized material', async () => {
    const [svc] = await trx()('service_catalog')
      .insert({ tenant: TENANT, service_name: `ZZ S6 plain ${randomUUID().slice(0, 8)}`, item_kind: 'product', billing_method: 'per_unit', default_rate: 5000, is_active: true, custom_service_type_id: TYPE_ID })
      .returning('service_id');
    const material = await addMaterial(
      trx() as unknown as Knex, TENANT,
      { parent_type: 'ticket', parent_id: TICKET, client_id: CLIENT, service_id: svc.service_id, quantity: 2, rate: 5000, currency_code: 'USD' },
      testState.user.user_id,
    ) as { ticket_material_id: string };
    const row = await rowFor(material.ticket_material_id);
    expect(row.asset_ownership).toBeNull();
    expect(row.is_serialized).toBe(false);
  });

  it('populates contract_name for a contract_covered row', async () => {
    const contractId = randomUUID();
    await trx()('contracts').insert({ tenant: TENANT, contract_id: contractId, contract_name: 'S6 Gold Support', billing_frequency: 'monthly', status: 'active', is_template: false, currency_code: 'USD' });
    await trx()('client_contracts').insert({ tenant: TENANT, client_contract_id: randomUUID(), client_id: CLIENT, contract_id: contractId, start_date: '2026-01-01', is_active: true });
    const [svc] = await trx()('service_catalog')
      .insert({ tenant: TENANT, service_name: `ZZ S6 covered ${randomUUID().slice(0, 8)}`, item_kind: 'product', billing_method: 'per_unit', default_rate: 5000, is_active: true, custom_service_type_id: TYPE_ID })
      .returning('service_id');
    const material = await addMaterial(
      trx() as unknown as Knex, TENANT,
      { parent_type: 'ticket', parent_id: TICKET, client_id: CLIENT, service_id: svc.service_id, quantity: 1, rate: 0, currency_code: 'USD', billing_mode: 'contract_covered', contract_id: contractId },
      testState.user.user_id,
    ) as { ticket_material_id: string };
    const row = await rowFor(material.ticket_material_id);
    expect(row).toMatchObject({ billing_mode: 'contract_covered', contract_id: contractId, contract_name: 'S6 Gold Support', asset_ownership: null });
    // The standalone test knex returns bigint as a string (the app's knexfile parses int8 to a number).
    expect(Number(row.rate)).toBe(0);
  });
});
