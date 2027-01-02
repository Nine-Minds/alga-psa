/**
 * S5 (plan pl-ceb990d9), T004/T005 entry points: a per-delivery asset_ownership override must
 * survive every server entry point that delivers a serialized, asset-creating unit and arrive at
 * createAndLinkDeliveredAsset. assetOwnership.db.test.ts proves the resolution rule by calling
 * addMaterial / fulfillSalesOrderLine directly; this suite drives the callers above them:
 *
 *   - fulfillAndInvoiceSoLine            (billing; the sales-order screen's fulfil action)
 *   - nativeTicketDataSource.materials.addTicketMaterial  (TicketDataSource -> tickets wrapper)
 *   - tickets addTicketMaterial          (packages/tickets materialCatalogActions)
 *   - billing addTicketMaterial / addProjectMaterial  (packages/billing materialActions)
 *   - projects addProjectMaterial        (packages/projects materialCatalogActions)
 *
 * Every product has default_asset_ownership 'msp' and every call overrides with 'client', so a
 * caller that drops the override would yield 'msp' and fail. Auth/RBAC kernels are real except the
 * session (withAuth) and coarse hasPermission, which are stubbed. Each case rolls back.
 * Run from the repository root:
 *   node scripts/run-workspace-db-tests.mjs server/src/test/integration/inventory/assetOwnershipEntryPoints.db.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';

const testState = vi.hoisted(() => ({
  trx: null as any,
  tenant: '',
  user: { user_id: '', user_type: 'internal', roles: [] as unknown[] } as Record<string, unknown>,
  permissions: new Set<string>(),
  afterCommitHooks: [] as Array<(root: unknown) => unknown>,
  createAssetRequests: [] as Array<Record<string, unknown>>,
}));

vi.mock('@alga-psa/db', async () => ({
  ...(await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db')),
  createTenantKnex: vi.fn(async () => ({ knex: testState.trx, tenant: testState.tenant })),
  registerAfterCommitWithConnection: (_trx: unknown, hook: (root: unknown) => unknown) => { testState.afterCommitHooks.push(hook); },
  withTransaction: vi.fn(async (_db: unknown, callback: (trx: Knex.Transaction) => Promise<unknown>) =>
    callback(testState.trx)),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) => fn(testState.user, { tenant: testState.tenant }, ...args),
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) =>
    testState.permissions.has(`${resource}:${action}`)),
}));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) =>
    testState.permissions.has(`${resource}:${action}`)),
}));
vi.mock('@alga-psa/authorization/rbac', () => ({
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) =>
    testState.permissions.has(`${resource}:${action}`)),
}));
vi.mock('@alga-psa/assets/actions', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/assets/actions')>('@alga-psa/assets/actions');
  return {
    ...actual,
    // The real create path (tag sequence, extension rows) on the case's transaction; the server
    // action itself needs a request session. Records the request so the log shows what arrived.
    createAsset: vi.fn(async (req: any) => {
      testState.createAssetRequests.push(req);
      return actual.createAssetInTransaction(testState.trx, testState.tenant, testState.user.user_id as string, req);
    }),
  };
});
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  reviveStoredWorkflowPayload: vi.fn(() => null),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import { recordStockMovement } from '@alga-psa/inventory/lib/movements';
import { fulfillAndInvoiceSoLine } from '@alga-psa/billing/actions/salesOrderInvoicingActions';
import {
  addTicketMaterial as billingAddTicketMaterial,
  addProjectMaterial as billingAddProjectMaterial,
} from '@alga-psa/billing/actions/materialActions';
import { addTicketMaterial as ticketsAddTicketMaterial } from '@alga-psa/tickets/actions/materialCatalogActions';
import { addProjectMaterial as projectsAddProjectMaterial } from '@alga-psa/projects/actions/materialCatalogActions';
import { nativeTicketDataSource } from '@alga-psa/tickets/lib/nativeTicketDataSource';
import {
  createInventoryTestTenant,
  getInventoryTestDatabaseConnection,
} from '../../../../../packages/inventory/src/test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();

let knex: Knex;
let TENANT: string;
let LOCATION: string;
let CLIENT: string;
let TICKET: string;
let TYPE_ID: string;
const trx = (): Knex.Transaction => testState.trx;

beforeAll(async () => {
  knex = knexLib({ client: 'pg', connection: databaseConnection, pool: { min: 1, max: 4 } });
  TENANT = await createInventoryTestTenant(knex);
  testState.tenant = TENANT;
  LOCATION = (await knex('stock_locations').where({ tenant: TENANT, is_default: true }).first()).location_id;
  CLIENT = (await knex('clients').where({ tenant: TENANT }).first()).client_id;
  TICKET = (await knex('tickets').where({ tenant: TENANT, client_id: CLIENT }).first()).ticket_id;
  TYPE_ID = (await knex('service_types').where({ tenant: TENANT }).first()).id;
  testState.user = { user_id: (await knex('users').where({ tenant: TENANT }).first()).user_id, user_type: 'internal', roles: [] };
});

beforeEach(async () => {
  testState.trx = await knex.transaction();
  testState.afterCommitHooks = [];
  testState.createAssetRequests = [];
  testState.permissions = new Set([
    'sales_order:read', 'sales_order:update',
    'ticket:read', 'ticket:update',
    'project:read', 'project:update',
    'billing:create', 'inventory:read', 'asset:create',
  ]);
});
afterEach(async () => {
  if (typeof testState.trx?.rollback === 'function') await testState.trx.rollback();
  testState.trx = null;
});
afterAll(async () => { await knex?.destroy(); });

/** Serialized, asset-creating product whose default ownership is 'msp', with one in-stock unit. */
async function makeMspDefaultProduct(): Promise<{ serviceId: string; unitId: string }> {
  const label = `vitest-s5ep-${randomUUID().slice(0, 8)}`;
  const [svc] = await trx()('service_catalog')
    .insert({ tenant: TENANT, service_name: `ZZ S5 ${label}`, sku: label, item_kind: 'product', billing_method: 'per_unit', default_rate: 150000, is_active: true, custom_service_type_id: TYPE_ID })
    .returning('service_id');
  await trx()('product_inventory_settings').insert({
    tenant: TENANT, service_id: svc.service_id, track_stock: true, is_serialized: true,
    creates_asset_on_delivery: true, default_asset_type: 'workstation', default_asset_ownership: 'msp',
    cost_currency: 'USD', default_location_id: LOCATION, average_cost: 4200,
  });
  const [unit] = await trx()('stock_units')
    .insert({ tenant: TENANT, service_id: svc.service_id, serial_number: `SN-${label}`, status: 'in_stock', location_id: LOCATION, cost_currency: 'USD', unit_cost: 4200, received_at: new Date(Date.now() - 3600_000).toISOString() })
    .returning('unit_id');
  await recordStockMovement(trx(), TENANT, { movement_type: 'receipt', service_id: svc.service_id, quantity: 1, to_location_id: LOCATION, unit_id: unit.unit_id, unit_cost: 4200 });
  return { serviceId: svc.service_id, unitId: unit.unit_id };
}

async function makeProject(): Promise<string> {
  const status = (await trx()('statuses').where({ tenant: TENANT }).first()).status_id;
  const suffix = randomUUID().slice(0, 8);
  const [project] = await trx()('projects')
    .insert({ tenant: TENANT, project_name: `S5 ownership ${suffix}`, client_id: CLIENT, status, wbs_code: suffix, project_number: `S5-${suffix}` })
    .returning('project_id');
  return project.project_id;
}

/** Runs the after-commit asset step (the case never commits), then reads the linked asset. */
async function deliveredOwnership(entryPoint: string, result: unknown, unitId: string): Promise<string> {
  expect(result, `${entryPoint} returned an error`).not.toHaveProperty('success', false);
  expect(result).not.toHaveProperty('permissionError');
  for (const hook of testState.afterCommitHooks.splice(0)) await hook(trx());
  const unit = await trx()('stock_units').where({ tenant: TENANT, unit_id: unitId }).first();
  expect(unit.client_id, `${entryPoint}: consuming client`).toBe(CLIENT);
  expect(unit.asset_id, `${entryPoint}: delivery should have linked an asset`).toBeTruthy();
  const asset = await trx()('assets').where({ tenant: TENANT, asset_id: unit.asset_id }).first();
  const requested = testState.createAssetRequests.map((r) => r.ownership);
  // Evidence line for the review guide: what createAsset received and what was stored.
  console.log(`[S5 entry point] ${entryPoint}: product default=msp, override=client -> createAsset.ownership=${JSON.stringify(requested)}, assets.ownership=${asset.ownership}`);
  expect(requested).toEqual(['client']);
  return asset.ownership;
}

const ticketInput = (serviceId: string, unitId: string) => ({
  ticket_id: TICKET, service_id: serviceId, quantity: 1, rate: 150000,
  currency_code: 'USD', unit_id: unitId, asset_ownership: 'client' as const,
});

describe('S5: the asset_ownership override reaches createAndLinkDeliveredAsset from every entry point', () => {
  it('fulfillAndInvoiceSoLine (sales-order screen fulfil action)', async () => {
    const { serviceId, unitId } = await makeMspDefaultProduct();
    const soId = randomUUID();
    const soLineId = randomUUID();
    await trx()('sales_orders').insert({ tenant: TENANT, so_id: soId, so_number: `SO-S5EP-${randomUUID().slice(0, 8)}`, client_id: CLIENT, status: 'confirmed', currency_code: 'USD', invoice_mode: 'manual', allocation_mode: 'soft' });
    await trx()('sales_order_lines').insert({ tenant: TENANT, so_line_id: soLineId, so_id: soId, service_id: serviceId, quantity_ordered: 1, quantity_fulfilled: 0, quantity_invoiced: 0, unit_price: 150000, fulfillment_type: 'from_stock' });

    const result = await fulfillAndInvoiceSoLine(soLineId, { unit_ids: [unitId], asset_ownership: 'client' });
    expect(result).toMatchObject({ fulfillment: { quantity_fulfilled: 1 }, invoice: null });
    expect(await deliveredOwnership('fulfillAndInvoiceSoLine', result, unitId)).toBe('client');
  });

  it('nativeTicketDataSource.materials.addTicketMaterial (TicketDataSource)', async () => {
    const { serviceId, unitId } = await makeMspDefaultProduct();
    const result = await nativeTicketDataSource.materials.addTicketMaterial(ticketInput(serviceId, unitId));
    expect(await deliveredOwnership('TicketDataSource.addTicketMaterial', result, unitId)).toBe('client');
  });

  it('tickets addTicketMaterial wrapper', async () => {
    const { serviceId, unitId } = await makeMspDefaultProduct();
    const result = await ticketsAddTicketMaterial(ticketInput(serviceId, unitId));
    expect(await deliveredOwnership('tickets addTicketMaterial', result, unitId)).toBe('client');
  });

  it('billing addTicketMaterial wrapper', async () => {
    const { serviceId, unitId } = await makeMspDefaultProduct();
    const result = await billingAddTicketMaterial(ticketInput(serviceId, unitId));
    expect(await deliveredOwnership('billing addTicketMaterial', result, unitId)).toBe('client');
  });

  it('projects addProjectMaterial wrapper', async () => {
    const { serviceId, unitId } = await makeMspDefaultProduct();
    const projectId = await makeProject();
    const result = await projectsAddProjectMaterial({
      project_id: projectId, service_id: serviceId, quantity: 1, rate: 150000,
      currency_code: 'USD', unit_id: unitId, asset_ownership: 'client',
    });
    expect(await deliveredOwnership('projects addProjectMaterial', result, unitId)).toBe('client');
  });

  it('billing addProjectMaterial wrapper', async () => {
    const { serviceId, unitId } = await makeMspDefaultProduct();
    const projectId = await makeProject();
    const result = await billingAddProjectMaterial({
      project_id: projectId, service_id: serviceId, quantity: 1, rate: 150000,
      currency_code: 'USD', unit_id: unitId, asset_ownership: 'client',
    });
    expect(await deliveredOwnership('billing addProjectMaterial', result, unitId)).toBe('client');
  });
});
