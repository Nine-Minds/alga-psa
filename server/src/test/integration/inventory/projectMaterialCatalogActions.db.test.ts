/**
 * Project material wrappers combine coarse RBAC with the real project-read kernel.
 * Published bundle narrowing is exercised against the migrated inventory DB; every
 * denial cases roll back their fixtures; dedicated hook cases verify real commit/rollback behavior.
 * Run with scripts/run-workspace-db-tests.mjs.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import knexLib, { type Knex } from 'knex';

const testState = vi.hoisted(() => ({
  trx: null as any,
  tenant: '',
  user: { user_id: '', user_type: 'internal', roles: [] as unknown[] } as Record<string, unknown>,
  permissions: new Set<string>(),
  publishedEvents: [] as Array<{ eventType: string; payload: unknown }>,
}));

vi.mock('@alga-psa/db', async () => ({
  ...(await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db')),
  createTenantKnex: vi.fn(async () => ({ knex: testState.trx })),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) => fn(testState.user, { tenant: testState.tenant }, ...args),
  withAuthCheck: (fn: any) => (...args: unknown[]) => fn(testState.user, ...args),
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
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(async () => undefined),
  reviveStoredWorkflowPayload: vi.fn(() => null),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async ({ eventType, payload }: { eventType: string; payload: unknown }) => {
    testState.publishedEvents.push({ eventType, payload });
  }),
}));

import * as tickets from '@alga-psa/tickets/actions/materialCatalogActions';
import * as billing from '@alga-psa/billing/actions/materialActions';
import { getServices as getBillingServices, searchServiceCatalogForPicker as billingPicker } from '@alga-psa/billing/actions/serviceActions';
import { getServices as getIntegrationServices } from '@alga-psa/integrations/actions/serviceCatalogActions';
import { getServices as getSchedulingServices } from '@alga-psa/scheduling/actions/serviceCatalogActions';
import { getServicesAsync as getClientServices } from '@alga-psa/clients/lib/billingHelpers';
import { getServices as getProjectServices } from '@alga-psa/projects/actions/serviceCatalogActions';
import { authorizeProjectRecordAccess } from '@alga-psa/projects/lib/projectReadAuthorization';
import { BillingEngine } from '@alga-psa/billing/lib/billing/billingEngine';
import Quote from '@alga-psa/billing/models/quote';
import QuoteItem from '@alga-psa/billing/models/quoteItem';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { runWithTenant, withTransaction } from '@alga-psa/db';
import { addMaterial as addInventoryMaterial } from '@alga-psa/inventory/lib';
import {
  addProjectMaterial,
  deleteProjectMaterial,
  getProjectMaterialBillingOptions,
  listProjectMaterials,
  updateProjectMaterial,
  searchServiceCatalogForPicker,
  getServicePrices,
  listAvailableStockUnitsForMaterial,
} from '@alga-psa/projects/actions/materialCatalogActions';
import { getProjectBillingOverview } from '@alga-psa/billing/actions/projectBillingConfigActions';
import {
  createInventoryTestTenant,
  getInventoryTestDatabaseConnection,
} from '../../../../../packages/inventory/src/test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();
if (typeof databaseConnection.password === 'string' && databaseConnection.password.startsWith('/')) {
  // Local wire-in env files point at container-only secret paths. Resolve the
  // matching checkout secret without ever logging its contents.
  databaseConnection.password = readFileSync(path.resolve(process.cwd(), '../secrets', path.basename(databaseConnection.password)), 'utf8').trim();
}
let knex: Knex;
let TENANT: string;
let FOREIGN_TENANT: string;
let LOCATION: string;
let USER: string;
let RESTRICTED: string;
let CLIENT_A: string;
let CLIENT_B: string;
let TYPE_ID: string;
let FOREIGN_MATERIAL_ID: string;
const ALL = ['project:read', 'project:update', 'ticket:read', 'ticket:update', 'billing:read', 'billing:create', 'billing:delete', 'inventory:read', 'asset:create'];

beforeAll(async () => {
  knex = knexLib({ client: 'pg', connection: databaseConnection, pool: { min: 1, max: 4 } });
  TENANT = await createInventoryTestTenant(knex);
  testState.tenant = TENANT;
  LOCATION = (await knex('stock_locations').where({ tenant: TENANT, is_default: true }).first()).location_id;
  USER = (await knex('users').where({ tenant: TENANT }).first()).user_id;
  CLIENT_A = (await knex('clients').where({ tenant: TENANT }).first()).client_id;
  TYPE_ID = (await knex('service_types').where({ tenant: TENANT }).first()).id;

  CLIENT_B = randomUUID();
  RESTRICTED = randomUUID();
  await knex.transaction(async (trx) => {
    await trx('clients').insert({ tenant: TENANT, client_id: CLIENT_B, client_name: 'Client B', billing_cycle: 'monthly' });
    await trx('users').insert({ tenant: TENANT, user_id: RESTRICTED, username: `restricted-${RESTRICTED}`, email: `r-${RESTRICTED}@example.invalid`, hashed_password: 'x', user_type: 'internal', first_name: 'R', last_name: 'User' });
    const bundle_id = randomUUID();
    const revision_id = randomUUID();
    await trx('authorization_bundles').insert({ tenant: TENANT, bundle_id, bundle_key: `materials-${bundle_id.slice(0, 8)}`, name: 'Client A projects', is_system: false, status: 'active' });
    await trx('authorization_bundle_revisions').insert({ tenant: TENANT, revision_id, bundle_id, revision_number: 1, lifecycle_state: 'published' });
    await trx('authorization_bundles').where({ tenant: TENANT, bundle_id }).update({ published_revision_id: revision_id });
    await trx('authorization_bundle_rules').insert(['project', 'ticket'].map((resource_type, position) => ({
      tenant: TENANT, bundle_id, revision_id, resource_type, action: 'read', template_key: 'selected_clients',
      effect: 'narrow', config: JSON.stringify({ selectedClientIds: [CLIENT_A] }), position,
    })));
    await trx('authorization_bundle_assignments').insert({ tenant: TENANT, bundle_id, target_type: 'user', target_id: RESTRICTED, status: 'active' });
  });

  // A material owned by another tenant proves the resolver does not become an existence oracle.
  FOREIGN_TENANT = await createInventoryTestTenant(knex);
  await knex.transaction(async (trx) => {
    const clientId = (await trx('clients').where({ tenant: FOREIGN_TENANT }).first()).client_id;
    const status = (await trx('statuses').where({ tenant: FOREIGN_TENANT }).first()).status_id;
    const typeId = (await trx('service_types').where({ tenant: FOREIGN_TENANT }).first()).id;
    const [project] = await trx('projects').insert({ tenant: FOREIGN_TENANT, project_name: 'Foreign project', client_id: clientId, status, wbs_code: randomUUID().slice(0, 8), project_number: `F-${randomUUID().slice(0, 8)}` }).returning('project_id');
    const [service] = await trx('service_catalog').insert({ tenant: FOREIGN_TENANT, service_name: 'Foreign product', item_kind: 'product', billing_method: 'per_unit', default_rate: 100, is_active: true, custom_service_type_id: typeId }).returning('service_id');
    const [material] = await trx('project_materials').insert({ tenant: FOREIGN_TENANT, project_id: project.project_id, client_id: clientId, service_id: service.service_id, quantity: 1, rate: 100, currency_code: 'USD' }).returning('project_material_id');
    FOREIGN_MATERIAL_ID = material.project_material_id;
  });
});

beforeEach(async () => {
  testState.trx = await knex.transaction();
  testState.user = { user_id: USER, user_type: 'internal', roles: [] };
  testState.permissions = new Set(ALL);
  testState.publishedEvents = [];
});
afterEach(async () => {
  if (typeof testState.trx?.rollback === 'function') await testState.trx.rollback();
  testState.trx = null;
});
afterAll(async () => { await knex?.destroy(); });

const trx = (): Knex.Transaction => testState.trx;
async function makeProject(clientId: string): Promise<string> {
  const status = (await trx()('statuses').where({ tenant: TENANT }).first()).status_id;
  const suffix = randomUUID().slice(0, 8);
  const [project] = await trx()('projects').insert({ tenant: TENANT, project_name: `Material ${suffix}`, client_id: clientId, status, wbs_code: suffix, project_number: `M-${suffix}` }).returning('project_id');
  const [config] = await trx()('project_billing_configs').insert({ tenant: TENANT, project_id: project.project_id, billing_model: 'time_and_materials', currency: 'USD' }).returning('config_id');
  await trx()('project_billing_schedule_entries').insert({ tenant: TENANT, config_id: config.config_id, entry_type: 'milestone', description: `Milestone ${suffix}`, amount: 10000, trigger_type: 'manual', status: 'pending' });
  return project.project_id;
}
async function makeProduct(options: { stock: number; reorder?: number; serialized?: boolean; createsAsset?: boolean }): Promise<string> {
  const suffix = randomUUID().slice(0, 8);
  const [service] = await trx()('service_catalog').insert({ tenant: TENANT, service_name: `Material product ${suffix}`, sku: suffix, item_kind: 'product', billing_method: 'per_unit', default_rate: 100, is_active: true, custom_service_type_id: TYPE_ID }).returning('service_id');
  await trx()('product_inventory_settings').insert({ tenant: TENANT, service_id: service.service_id, track_stock: true, is_serialized: options.serialized ?? false, creates_asset_on_delivery: options.createsAsset ?? false, reorder_point: options.reorder ?? null, cost_currency: 'USD', default_location_id: LOCATION });
  if (options.serialized) {
    await trx()('stock_units').insert({ tenant: TENANT, service_id: service.service_id, serial_number: `SER-${suffix}`, status: 'in_stock', location_id: LOCATION, unit_cost: 25, cost_currency: 'USD' });
  } else {
    await trx()('stock_levels').insert({ tenant: TENANT, service_id: service.service_id, location_id: LOCATION, quantity_on_hand: options.stock, reserved_quantity: 0, held_quantity: 0, reorder_point: options.reorder ?? null });
  }
  return service.service_id;
}
async function seedMaterial(projectId: string, clientId: string, serviceId: string, rate = 100): Promise<string> {
  const [material] = await trx()('project_materials').insert({ tenant: TENANT, project_id: projectId, client_id: clientId, service_id: serviceId, quantity: 1, rate, currency_code: 'USD', billing_destination: 'next_project_invoice' }).returning('project_material_id');
  return material.project_material_id;
}
async function seedConsumedMaterial(projectId: string, clientId: string, serviceId: string): Promise<string> {
  const material: any = await addInventoryMaterial(trx(), TENANT, {
    parent_type: 'project', parent_id: projectId, client_id: clientId, service_id: serviceId,
    quantity: 1, rate: 321, currency_code: 'USD',
  }, USER);
  return material.project_material_id;
}
const count = async (table: string, where: Record<string, unknown>) => Number((await trx()(table).where({ tenant: TENANT, ...where }).count<{ c: string }>('* as c').first())?.c ?? 0);

describe('project material actions: coarse RBAC and record scope', () => {
  beforeEach(() => { testState.user = { user_id: RESTRICTED, user_type: 'internal', roles: [] }; });

  it('denies out-of-bundle list and billing reads while preserving in-bundle data', async () => {
    const projectA = await makeProject(CLIENT_A);
    const projectB = await makeProject(CLIENT_B);
    const product = await makeProduct({ stock: 4 });
    await seedMaterial(projectA, CLIENT_A, product, 125);
    await seedMaterial(projectB, CLIENT_B, product, 250);

    expect(isActionPermissionError(await listProjectMaterials(projectB))).toBe(true);
    expect(isActionPermissionError(await getProjectMaterialBillingOptions(projectB))).toBe(true);
    expect(await listProjectMaterials(projectB)).toEqual(await listProjectMaterials(randomUUID()));
    expect(await getProjectMaterialBillingOptions(projectB)).toEqual(await getProjectMaterialBillingOptions(randomUUID()));
    const materials: any = await listProjectMaterials(projectA);
    expect(materials).toHaveLength(1);
    expect(Number(materials[0].rate)).toBe(125);
    expect(await getProjectMaterialBillingOptions(projectA)).toMatchObject({ project_currency: 'USD', entries: [{ description: expect.stringContaining('Milestone') }] });
  });

  it('denies out-of-bundle add without changing material, billing or inventory state', async () => {
    const projectB = await makeProject(CLIENT_B);
    const product = await makeProduct({ stock: 5 });
    const before = { materials: await count('project_materials', { project_id: projectB }), movements: await count('stock_movements', { service_id: product }), stock: Number((await trx()('stock_levels').where({ tenant: TENANT, service_id: product, location_id: LOCATION }).first()).quantity_on_hand), billing: await count('project_billing_configs', { project_id: projectB }) };
    const result = await addProjectMaterial({ project_id: projectB, service_id: product, quantity: 2, rate: 100, currency_code: 'USD' });
    expect(isActionPermissionError(result)).toBe(true);
    expect({ materials: await count('project_materials', { project_id: projectB }), movements: await count('stock_movements', { service_id: product }), stock: Number((await trx()('stock_levels').where({ tenant: TENANT, service_id: product, location_id: LOCATION }).first()).quantity_on_hand), billing: await count('project_billing_configs', { project_id: projectB }) }).toEqual(before);
  });

  it('denies out-of-bundle update by material id without changing billing state', async () => {
    const projectB = await makeProject(CLIENT_B);
    const product = await makeProduct({ stock: 5 });
    const materialId = await seedMaterial(projectB, CLIENT_B, product, 321);
    const beforeMaterial = await trx()('project_materials').where({ tenant: TENANT, project_material_id: materialId }).first();
    expect(isActionPermissionError(await updateProjectMaterial(materialId, { rate: 999, billing_destination: 'separate' }))).toBe(true);
    const afterMaterial = await trx()('project_materials').where({ tenant: TENANT, project_material_id: materialId }).first();
    expect({ rate: Number(afterMaterial.rate), destination: afterMaterial.billing_destination }).toEqual({ rate: Number(beforeMaterial.rate), destination: beforeMaterial.billing_destination });
  });

  it('denies out-of-bundle delete by material id without restoring stock or removing movement history', async () => {
    const projectB = await makeProject(CLIENT_B);
    const product = await makeProduct({ stock: 5 });
    const materialId = await seedConsumedMaterial(projectB, CLIENT_B, product);
    const beforeStock = Number((await trx()('stock_levels').where({ tenant: TENANT, service_id: product, location_id: LOCATION }).first()).quantity_on_hand);
    const beforeMoves = await count('stock_movements', { service_id: product });
    expect(isActionPermissionError(await deleteProjectMaterial(materialId))).toBe(true);
    expect(await trx()('project_materials').where({ tenant: TENANT, project_material_id: materialId }).first()).toBeDefined();
    expect(Number((await trx()('stock_levels').where({ tenant: TENANT, service_id: product, location_id: LOCATION }).first()).quantity_on_hand)).toBe(beforeStock);
    expect(await count('stock_movements', { service_id: product })).toBe(beforeMoves);
  });

  it('maps missing and foreign-tenant material IDs to the same update permission error', async () => {
    const projectB = await makeProject(CLIENT_B);
    const product = await makeProduct({ stock: 5 });
    const inaccessibleId = await seedMaterial(projectB, CLIENT_B, product, 321);
    const beforeInaccessible = await trx()('project_materials').where({ tenant: TENANT, project_material_id: inaccessibleId }).first();
    const beforeForeign = await knex('project_materials').where({ tenant: FOREIGN_TENANT, project_material_id: FOREIGN_MATERIAL_ID }).first();

    const missingUpdate = await updateProjectMaterial(randomUUID(), { rate: 500, billing_destination: 'separate' });
    const foreignUpdate = await updateProjectMaterial(FOREIGN_MATERIAL_ID, { rate: 500, billing_destination: 'separate' });
    const inaccessibleUpdate = await updateProjectMaterial(inaccessibleId, { rate: 500, billing_destination: 'separate' });
    expect(isActionPermissionError(inaccessibleUpdate)).toBe(true);
    expect(missingUpdate).toEqual(inaccessibleUpdate);
    expect(foreignUpdate).toEqual(inaccessibleUpdate);

    const missingDelete = await deleteProjectMaterial(randomUUID());
    const foreignDelete = await deleteProjectMaterial(FOREIGN_MATERIAL_ID);
    const inaccessibleDelete = await deleteProjectMaterial(inaccessibleId);
    expect(isActionPermissionError(inaccessibleDelete)).toBe(true);
    expect(missingDelete).toEqual(inaccessibleDelete);
    expect(foreignDelete).toEqual(inaccessibleDelete);
    expect(await trx()('project_materials').where({ tenant: TENANT, project_material_id: inaccessibleId }).first()).toEqual(beforeInaccessible);
    expect(await knex('project_materials').where({ tenant: FOREIGN_TENANT, project_material_id: FOREIGN_MATERIAL_ID }).first()).toEqual(beforeForeign);
  });

  it.each([true, false])('allows in-bundle edits with billing configuration present=%s', async (hasConfig) => {
    const projectA = await makeProject(CLIENT_A);
    const product = await makeProduct({ stock: 5 });
    const materialId = await seedConsumedMaterial(projectA, CLIENT_A, product);
    const config = await trx()('project_billing_configs').where({ tenant: TENANT, project_id: projectA }).first();
    const entry = await trx()('project_billing_schedule_entries').where({ tenant: TENANT, config_id: config.config_id }).first();
    if (!hasConfig) {
      await trx()('project_billing_schedule_entries').where({ tenant: TENANT, config_id: config.config_id }).delete();
      await trx()('project_billing_configs').where({ tenant: TENANT, config_id: config.config_id }).delete();
    }
    const beforeStock = await trx()('stock_levels').where({ tenant: TENANT, service_id: product }).first();
    const beforeMoves = await count('stock_movements', { service_id: product });
    const input = {
      rate: 750,
      billing_destination: hasConfig ? 'schedule_entry' as const : 'separate' as const,
      billing_schedule_entry_id: hasConfig ? entry.schedule_entry_id : null,
    };
    const updated: any = await updateProjectMaterial(materialId, input);
    expect(updated).toMatchObject({ project_material_id: materialId, billing_destination: input.billing_destination, billing_schedule_entry_id: input.billing_schedule_entry_id });
    expect(Number(updated.rate)).toBe(750);
    const persisted = await trx()('project_materials').where({ tenant: TENANT, project_material_id: materialId }).first();
    expect(persisted).toMatchObject({ billing_destination: input.billing_destination, billing_schedule_entry_id: input.billing_schedule_entry_id });
    expect(Number(persisted.rate)).toBe(750);
    expect(await trx()('stock_levels').where({ tenant: TENANT, service_id: product }).first()).toEqual(beforeStock);
    expect(await count('stock_movements', { service_id: product })).toBe(beforeMoves);
  });

  it('allows in-bundle add/delete and applies inventory effects', async () => {
    const projectA = await makeProject(CLIENT_A);
    const lowStockProduct = await makeProduct({ stock: 3, reorder: 1 });
    const added: any = await addProjectMaterial({ project_id: projectA, service_id: lowStockProduct, quantity: 2, rate: 500, currency_code: 'USD' });
    expect(added).toMatchObject({ project_id: projectA, billing_destination: 'next_project_invoice' });
    expect(Number((await trx()('stock_levels').where({ tenant: TENANT, service_id: lowStockProduct, location_id: LOCATION }).first()).quantity_on_hand)).toBe(1);
    expect(await count('stock_movements', { service_id: lowStockProduct, movement_type: 'consume' })).toBe(1);
    const deleteProduct = await makeProduct({ stock: 2 });
    const materialId = await seedConsumedMaterial(projectA, CLIENT_A, deleteProduct);
    const deleteStock = () => trx()('stock_levels').where({ tenant: TENANT, service_id: deleteProduct, location_id: LOCATION }).first();
    expect(Number((await deleteStock()).quantity_on_hand)).toBe(1);
    expect(await deleteProjectMaterial(materialId)).toBeUndefined();
    expect(await trx()('project_materials').where({ tenant: TENANT, project_material_id: materialId }).first()).toBeUndefined();
    expect(Number((await deleteStock()).quantity_on_hand)).toBe(2);
    expect(await count('stock_movements', { service_id: deleteProduct, movement_type: 'return_restock' })).toBe(1);

    const serialized = await makeProduct({ stock: 0, serialized: true, createsAsset: true });
    const unitId = (await trx()('stock_units').where({ tenant: TENANT, service_id: serialized }).first()).unit_id;
    const delivered: any = await addProjectMaterial({ project_id: projectA, service_id: serialized, unit_id: unitId, quantity: 1, rate: 900, currency_code: 'USD' });
    expect(delivered.project_id).toBe(projectA);
    expect((await trx()('stock_units').where({ tenant: TENANT, unit_id: unitId }).first()).status).toBe('delivered');
  });

  it('runs stock-low publication and persists the delivered asset link after commit', async () => {
    await trx().rollback();
    testState.trx = null;
    let projectId = '';
    let lowStockServiceId = '';
    let serializedServiceId = '';
    let unitId = '';

    await withTransaction(knex, async (outer) => {
      testState.trx = outer;
      projectId = await makeProject(CLIENT_A);
      lowStockServiceId = await makeProduct({ stock: 3, reorder: 1 });
      serializedServiceId = await makeProduct({ stock: 0, serialized: true, createsAsset: true });
      unitId = (await outer('stock_units').where({ tenant: TENANT, service_id: serializedServiceId }).first()).unit_id;
      testState.trx = knex;
    });

    await withTransaction(knex, async (outer) => {
      testState.trx = outer;
      const lowStockAdd: any = await addProjectMaterial({ project_id: projectId, service_id: lowStockServiceId, quantity: 2, rate: 500, currency_code: 'USD' });
      const assetAdd: any = await addProjectMaterial({ project_id: projectId, service_id: serializedServiceId, unit_id: unitId, quantity: 1, rate: 900, currency_code: 'USD' });
      expect(lowStockAdd.project_id).toBe(projectId);
      expect(assetAdd.project_id).toBe(projectId);
      expect(testState.publishedEvents).toEqual([]);
      expect(await outer('assets').where({ tenant: TENANT, stock_unit_id: unitId }).first()).toBeUndefined();
      testState.trx = knex;
    });

    expect(testState.publishedEvents.some((event) => event.eventType === 'INVENTORY_STOCK_LOW')).toBe(true);
    const unit = await knex('stock_units').where({ tenant: TENANT, unit_id: unitId }).first();
    expect(unit.status).toBe('delivered');
    expect(unit.asset_id).toBeTruthy();
    expect(await knex('assets').where({ tenant: TENANT, asset_id: unit.asset_id, stock_unit_id: unitId }).first()).toBeDefined();
    expect(Number((await knex('stock_levels').where({ tenant: TENANT, service_id: lowStockServiceId, location_id: LOCATION }).first()).quantity_on_hand)).toBe(1);
  });

  it('drops stock-low and asset-link effects when the consuming transaction rolls back', async () => {
    await trx().rollback();
    testState.trx = null;
    let projectId = '';
    let lowStockServiceId = '';
    let serializedServiceId = '';
    let unitId = '';

    await withTransaction(knex, async (outer) => {
      testState.trx = outer;
      projectId = await makeProject(CLIENT_A);
      lowStockServiceId = await makeProduct({ stock: 3, reorder: 1 });
      serializedServiceId = await makeProduct({ stock: 0, serialized: true, createsAsset: true });
      unitId = (await outer('stock_units').where({ tenant: TENANT, service_id: serializedServiceId }).first()).unit_id;
      testState.trx = knex;
    });

    testState.publishedEvents = [];
    await expect(withTransaction(knex, async (outer) => {
      testState.trx = outer;
      await addProjectMaterial({ project_id: projectId, service_id: lowStockServiceId, quantity: 2, rate: 500, currency_code: 'USD' });
      await addProjectMaterial({ project_id: projectId, service_id: serializedServiceId, unit_id: unitId, quantity: 1, rate: 900, currency_code: 'USD' });
      testState.trx = knex;
      throw new Error('force material transaction rollback');
    })).rejects.toThrow('force material transaction rollback');
    testState.trx = knex;

    expect(testState.publishedEvents).toEqual([]);
    expect(await knex('project_materials').where({ tenant: TENANT, project_id: projectId })).toHaveLength(0);
    expect(Number((await knex('stock_levels').where({ tenant: TENANT, service_id: lowStockServiceId, location_id: LOCATION }).first()).quantity_on_hand)).toBe(3);
    expect(await knex('stock_movements').where({ tenant: TENANT, service_id: lowStockServiceId, movement_type: 'consume' })).toHaveLength(0);
    const unit = await knex('stock_units').where({ tenant: TENANT, unit_id: unitId }).first();
    expect(unit.status).toBe('in_stock');
    expect(unit.asset_id).toBeNull();
    expect(await knex('assets').where({ tenant: TENANT, stock_unit_id: unitId })).toHaveLength(0);
  });
});

async function makeTicket(clientId: string) {
  const seed = await trx()('tickets').where({ tenant: TENANT }).first('board_id', 'status_id', 'priority_id');
  const ticketId = randomUUID();
  await trx()('tickets').insert({
    ...seed, tenant: TENANT, ticket_id: ticketId, ticket_number: `M-${ticketId}`,
    title: 'Material authorization fixture', entered_by: USER, client_id: clientId,
  });
  return ticketId;
}

const inputFor = (service_id: string) => ({ service_id, quantity: 1, rate: 100, currency_code: 'USD' });

describe('material parent boundary', () => {
  it('T001 conceals out-of-bundle ticket materials and preserves authorized stock mutations', async () => {
    const hidden = await makeTicket(CLIENT_B);
    const visible = await makeTicket(CLIENT_A);
    const product = await makeProduct({ stock: 5 });
    const input = inputFor(product);
    const existing = await tickets.addTicketMaterial({ ...input, ticket_id: hidden });
    expect(existing).toHaveProperty('ticket_material_id');
    const id = (existing as { ticket_material_id: string }).ticket_material_id;
    const snapshot = await trx()('stock_levels').where({ tenant: TENANT, service_id: product }).first();
    testState.user.user_id = RESTRICTED;
    expect(isActionPermissionError(await tickets.listTicketMaterials(hidden))).toBe(true);
    expect(isActionPermissionError(await tickets.listClientActiveContractsForMaterial(hidden))).toBe(true);
    expect(isActionPermissionError(await tickets.addTicketMaterial({ ...input, ticket_id: hidden }))).toBe(true);
    const missing = randomUUID();
    const materialQuery = trx()('ticket_materials').where({ tenant: TENANT, ticket_material_id: id });
    const materialBefore = await materialQuery.clone().first();
    const edit = { quantity: 2, description: 'refused' };
    const hiddenUpdate = await tickets.updateTicketMaterial(id, edit);
    const hiddenDelete = await tickets.deleteTicketMaterial(id);
    expect(isActionPermissionError(hiddenUpdate)).toBe(true);
    expect(isActionPermissionError(hiddenDelete)).toBe(true);
    expect(await tickets.updateTicketMaterial(missing, edit)).toEqual(hiddenUpdate);
    expect(await tickets.deleteTicketMaterial(missing)).toEqual(hiddenDelete);
    expect(await materialQuery.clone().first()).toEqual(materialBefore);
    expect(await count('ticket_materials', { ticket_id: hidden })).toBe(1);
    expect(await count('stock_movements', { service_id: product })).toBe(1);
    expect(await trx()('stock_levels').where({ tenant: TENANT, service_id: product }).first()).toEqual(snapshot);

    const added = await tickets.addTicketMaterial({ ...input, ticket_id: visible }) as { ticket_material_id: string };
    expect(await tickets.listTicketMaterials(visible)).toMatchObject([{ ticket_material_id: added.ticket_material_id }]);
    expect(await tickets.deleteTicketMaterial(added.ticket_material_id)).toBeUndefined();
    expect(await trx()('stock_levels').where({ tenant: TENANT, service_id: product }).first())
      .toMatchObject({ quantity_on_hand: snapshot.quantity_on_hand });
  });

  it('T004/T005 refuse portal billing materials before consuming serialized stock, and admit an MSP user', async () => {
    const ticket = await makeTicket(CLIENT_B);
    const project = await makeProject(CLIENT_B);
    const product = await makeProduct({ stock: 0, serialized: true });
    const unitQuery = trx()('stock_units').where({ tenant: TENANT, service_id: product });
    const { unit_id } = await unitQuery.clone().first();
    const input = { ...inputFor(product), unit_id };
    const materialId = await seedMaterial(project, CLIENT_B, product);
    testState.user.user_type = 'client';
    expect(isActionPermissionError(await billing.addTicketMaterial({ ...input, ticket_id: ticket }))).toBe(true);
    expect(isActionPermissionError(await billing.addProjectMaterial({ ...input, project_id: project }))).toBe(true);
    expect(isActionPermissionError(await billing.listTicketMaterials(ticket))).toBe(true);
    expect(isActionPermissionError(await billing.listProjectMaterials(project))).toBe(true);
    expect(isActionPermissionError(await billing.deleteTicketMaterial(randomUUID()))).toBe(true);
    expect(isActionPermissionError(await billing.deleteProjectMaterial(materialId))).toBe(true);
    expect(await unitQuery.clone().first()).toMatchObject({ status: 'in_stock' });
    expect(await count('stock_movements', { service_id: product })).toBe(0);
    expect(await count('ticket_materials', { ticket_id: ticket })).toBe(0);
    expect(await count('project_materials', { project_id: project })).toBe(1);
    testState.user.user_type = 'internal';
    expect(await billing.addTicketMaterial({ ...input, ticket_id: ticket })).toHaveProperty('ticket_material_id');
    expect(await unitQuery.clone().first()).toMatchObject({ status: 'delivered', client_id: CLIENT_B });
    expect(await count('stock_movements', { service_id: product, movement_type: 'consume' })).toBe(1);
  });

  it('T005 denies billing list, add and delete on both hidden parent types', async () => {
    const ticket = await makeTicket(CLIENT_B);
    const project = await makeProject(CLIENT_B);
    const product = await makeProduct({ stock: 5 });
    const input = inputFor(product);
    const ticketRow = await billing.addTicketMaterial({ ...input, ticket_id: ticket }) as { ticket_material_id: string };
    const projectRow = await billing.addProjectMaterial({ ...input, project_id: project }) as { project_material_id: string };
    testState.user.user_id = RESTRICTED;
    expect(isActionPermissionError(await billing.listTicketMaterials(ticket))).toBe(true);
    expect(isActionPermissionError(await billing.listProjectMaterials(project))).toBe(true);
    expect(isActionPermissionError(await billing.addTicketMaterial({ ...input, ticket_id: ticket }))).toBe(true);
    expect(isActionPermissionError(await billing.addProjectMaterial({ ...input, project_id: project }))).toBe(true);
    const queries = [
      trx()('ticket_materials').where({ tenant: TENANT, ticket_id: ticket }),
      trx()('project_materials').where({ tenant: TENANT, project_id: project }),
      trx()('stock_levels').where({ tenant: TENANT, service_id: product }),
      trx()('stock_movements').where({ tenant: TENANT, service_id: product }).orderBy('movement_id'),
    ];
    const before = await Promise.all(queries.map(query => query.clone()));
    const hiddenTicket = await billing.deleteTicketMaterial(ticketRow.ticket_material_id);
    const hiddenProject = await billing.deleteProjectMaterial(projectRow.project_material_id);
    expect(isActionPermissionError(hiddenTicket)).toBe(true);
    expect(isActionPermissionError(hiddenProject)).toBe(true);
    expect(await billing.deleteTicketMaterial(randomUUID())).toEqual(hiddenTicket);
    expect(await billing.deleteProjectMaterial(randomUUID())).toEqual(hiddenProject);
    expect(await Promise.all(queries.map(query => query.clone()))).toEqual(before);
    expect(await count('ticket_materials', { ticket_id: ticket })).toBe(1);
    expect(await count('project_materials', { project_id: project })).toBe(1);
    expect(await count('stock_movements', { service_id: product })).toBe(2);
  });

  it('T002 billing selection sees material charges only for the parent client', async () => {
    const project = await makeProject(CLIENT_A);
    const ticket = await makeTicket(CLIENT_A);
    const product = await makeProduct({ stock: 5 });
    const engine = BillingEngine.forTransaction(trx(), TENANT);
    const period = { startDate: '2025-01-01', endDate: '2099-01-01' } as Parameters<BillingEngine['calculateMaterialCharges']>[1];
    const ticketCharge = await tickets.addTicketMaterial({ ...inputFor(product), ticket_id: ticket });
    const projectCharge = await addProjectMaterial({ ...inputFor(product), project_id: project });
    expect(ticketCharge).toHaveProperty('client_id', CLIENT_A);
    expect(projectCharge).toHaveProperty('client_id', CLIENT_A);
    for (const projectId of [undefined, project]) {
      await expect(engine['calculateMaterialCharges'](CLIENT_B, period, 'USD', projectId)).resolves.toEqual([]);
      await expect(engine['calculateMaterialCharges'](CLIENT_A, period, 'USD', projectId))
        .resolves.toMatchObject([{ serviceId: product, quantity: 1 }]);
    }
  });

  it('T008 enforces project update narrowing even when the project is readable', async () => {
    const role = await trx()('authorization_bundle_assignments').where({ tenant: TENANT, target_id: RESTRICTED }).first('bundle_id');
    await trx()('authorization_bundle_rules').where({ tenant: TENANT, bundle_id: role.bundle_id, resource_type: 'project' }).update({ action: 'update' });
    testState.user.user_id = RESTRICTED;
    const hiddenOnUpdate = await makeProject(CLIENT_B);
    const visible = await makeProject(CLIENT_A);
    const user = testState.user as unknown as Parameters<typeof authorizeProjectRecordAccess>[2];
    await expect(authorizeProjectRecordAccess(trx(), TENANT, user, hiddenOnUpdate, 'read')).resolves.toHaveProperty('project_id', hiddenOnUpdate);
    await expect(authorizeProjectRecordAccess(trx(), TENANT, user, hiddenOnUpdate, 'update')).rejects.toThrow('Cannot access project');
    await expect(authorizeProjectRecordAccess(trx(), TENANT, user, randomUUID(), 'read')).rejects.toThrow('Cannot access project');
    await expect(authorizeProjectRecordAccess(trx(), TENANT, user, visible, 'update')).resolves.toHaveProperty('project_id', visible);
    const product = await makeProduct({ stock: 5 });
    expect(isActionPermissionError(await addProjectMaterial({ ...inputFor(product), project_id: hiddenOnUpdate }))).toBe(true);
    expect(await count('stock_movements', { service_id: product })).toBe(0);
  });
});

describe('authorized catalog projections', () => {
  const sensitiveKeys = ['default_rate', 'cost', 'cost_currency', 'on_hand_total', 'free_total', 'reorder_point'];
  const createdProduct = async (serialized = false) => {
    const product = await makeProduct({ stock: 5, serialized, reorder: 2 });
    const [row] = await trx()('service_catalog').where({ tenant: TENANT, service_id: product })
      .update({ cost: 55, cost_currency: 'USD', billing_method: 'fixed', unit_of_measure: 'each' })
      .returning('sku');
    await trx()('service_prices').insert({ tenant: TENANT, service_id: product, currency_code: 'USD', rate: 125 });
    return { product, options: { search: row.sku } };
  };

  it('T009/T011 the ticket picker, its prices and serialized choices require both MSP catalog grants', async () => {
    const { product, options } = await createdProduct(true);
    for (const grants of [[], ['service:read'], ['inventory:read'], ['service:read', 'inventory:read']]) {
      testState.permissions = new Set(grants);
      for (const principal of ['internal', 'client']) {
        testState.user.user_type = principal;
        const allowed = principal === 'internal' && grants.length === 2;
        const result = await tickets.searchServiceCatalogForPicker(options);
        expect(result.totalCount).toBe(allowed ? 1 : 0);
        expect(await tickets.getServicePrices(product)).toHaveLength(allowed ? 1 : 0);
        expect(await tickets.listAvailableStockUnitsForMaterial(product)).toHaveLength(allowed ? 1 : 0);
        if (allowed) {
          expect(result.items[0]).toHaveProperty('reorder_point', 2);
          expect(result.items[0]).not.toHaveProperty('cost');
          expect(result.items[0]).not.toHaveProperty('cost_currency');
        }
      }
    }
  });

  it('T009/T011 the project picker needs service:read; stock and unit choices need inventory:read; cost needs service:update', async () => {
    const { product, options } = await createdProduct(true);
    const stockKeys = ['on_hand_total', 'free_total', 'reorder_point'];
    for (const grants of [[], ['service:read'], ['inventory:read'], ['service:read', 'inventory:read']]) {
      testState.permissions = new Set(grants);
      for (const principal of ['internal', 'client']) {
        testState.user.user_type = principal;
        const listed = principal === 'internal' && grants.includes('service:read');
        const stocked = listed && grants.includes('inventory:read');
        const result = await searchServiceCatalogForPicker(options);
        expect(result.totalCount).toBe(listed ? 1 : 0);
        expect(await getServicePrices(product)).toHaveLength(listed ? 1 : 0);
        expect(await listAvailableStockUnitsForMaterial(product)).toHaveLength(stocked ? 1 : 0);
        if (listed) {
          for (const field of ['cost', 'cost_currency']) expect(result.items[0]).not.toHaveProperty(field);
          for (const field of stockKeys) {
            if (stocked) expect(result.items[0]).toHaveProperty(field);
            else expect(result.items[0]).not.toHaveProperty(field);
          }
        }
      }
    }
    testState.user.user_type = 'internal';
    testState.permissions.add('service:update');
    expect((await searchServiceCatalogForPicker(options)).items[0]).toMatchObject({ cost: 55, cost_currency: 'USD', on_hand_total: expect.any(Number) });
  });

  describe('a Project Manager with the default grants', () => {
    const { getProductPermissions } = createRequire(import.meta.url)(
      path.resolve(process.cwd(), 'migrations/utils/permissions/catalog.cjs'),
    );
    const defaultProjectManagerGrants = (): Set<string> => new Set(
      getProductPermissions('psa')
        .filter((entry: any) => entry.msp && entry.defaultGrants?.psa?.includes('msp:Project Manager'))
        .map((entry: any) => `${entry.resource}:${entry.action}`),
    );
    beforeEach(() => { testState.permissions = defaultProjectManagerGrants(); });

    it('lists an untracked product without cost or stock values and adds it to a project', async () => {
      expect(testState.permissions.has('inventory:read')).toBe(false);
      expect(testState.permissions.has('service:update')).toBe(false);
      const projectId = await makeProject(CLIENT_A);
      const { product, options } = await createdProduct();
      await trx()('product_inventory_settings').where({ tenant: TENANT, service_id: product }).update({ track_stock: false });

      const result = await searchServiceCatalogForPicker(options);
      expect(result).toMatchObject({ totalCount: 1, items: [{ service_id: product }] });
      for (const field of ['cost', 'cost_currency', 'on_hand_total', 'free_total', 'reorder_point']) {
        expect(result.items[0]).not.toHaveProperty(field);
      }
      expect(await getServicePrices(product)).toMatchObject([{ currency_code: 'USD' }]);

      const added = await addProjectMaterial({ project_id: projectId, service_id: product, quantity: 1, rate: 125, currency_code: 'USD' });
      expect(added).toMatchObject({ project_id: projectId, service_id: product });
      expect(await count('project_materials', { project_id: projectId })).toBe(1);
    });

    it('is told why a serialized product cannot be added, and nothing is written', async () => {
      const projectId = await makeProject(CLIENT_A);
      const { product } = await createdProduct(true);
      expect(await listAvailableStockUnitsForMaterial(product)).toEqual([]);

      const refused = await addProjectMaterial({ project_id: projectId, service_id: product, quantity: 1, rate: 125, currency_code: 'USD' });
      expect(refused).toMatchObject({ actionError: expect.stringContaining('inventory read permission') });
      expect(await count('project_materials', { project_id: projectId })).toBe(0);
    });
  });

  it('T010 billing picker and paginated list preserve the same item set with and without cost access', async () => {
    const { product, options } = await createdProduct();
    const pick = () => billingPicker({ ...options, limit: 1 });
    const list = () => getBillingServices(1, 1, { ...options, item_kind: 'product' });
    testState.permissions = new Set(['billing:read']);
    expect(isActionPermissionError(await list())).toBe(true);
    testState.permissions.add('service:update');
    expect(isActionPermissionError(await list())).toBe(true);
    testState.permissions = new Set(['service:read']);
    const picker = await pick();
    const services = await list();
    expect(picker).toMatchObject({ items: [{ service_id: product }], totalCount: 1 });
    expect(services).toMatchObject({ services: [{ service_id: product }], totalCount: 1, page: 1, pageSize: 1 });
    for (const item of [...(picker as any).items, ...(services as any).services]) {
      for (const field of sensitiveKeys.slice(1)) expect(item).not.toHaveProperty(field);
    }
    testState.permissions.add('service:update');
    expect(await pick()).toMatchObject({ items: [{ service_id: product, cost: 55, cost_currency: 'USD' }], totalCount: 1 });
    expect(await list()).toMatchObject({ services: [{ service_id: product, cost: 55, cost_currency: 'USD' }], totalCount: 1 });
  });

  it('T012 operational selectors return only choice fields for technicians and deny unauthorized roles', async () => {
    for (const getServices of [getProjectServices, getIntegrationServices, getSchedulingServices]) {
      testState.permissions = new Set(['project:read', 'billing:read', 'time_entry:read']);
      await expect(getServices(1, 1)).rejects.toThrow('Permission denied');
      testState.permissions.add('service:read');
      const result = await getServices(1, 1);
      expect(result.totalCount).toBe(3);
      const expectedFields = ['service_id', 'service_name', 'item_kind', 'billing_method', 'unit_of_measure'];
      if (getServices === getIntegrationServices) expectedFields.push('sku');
      expect(Object.keys(result.services[0]).sort()).toEqual(expectedFields.sort());
      testState.user.user_type = 'client';
      await expect(getServices(1, 1)).rejects.toThrow('Permission denied');
      testState.user.user_type = 'internal';
    }
  });

  it('F011 client default-service chooser returns cost keys only with service:update', async () => {
    const list = async () => (await getClientServices(1, 999, { item_kind: 'any' })).services;
    testState.permissions = new Set(['service:read']);
    const restricted = await list();
    expect(restricted.length).toBeGreaterThan(0);
    for (const service of restricted) {
      expect(service).not.toHaveProperty('cost');
      expect(service).not.toHaveProperty('cost_currency');
    }
    testState.permissions.add('service:update');
    for (const service of await list()) expect(service).toHaveProperty('cost_currency');
  });

  it('T013 material list cost keys are conditional on service:update', async () => {
    const { product } = await createdProduct();
    const project = await makeProject(CLIENT_A);
    const ticket = await makeTicket(CLIENT_A);
    await seedMaterial(project, CLIENT_A, product);
    await tickets.addTicketMaterial({ ...inputFor(product), ticket_id: ticket });
    for (const result of [await listProjectMaterials(project), await tickets.listTicketMaterials(ticket)]) {
      expect(result).toHaveLength(1);
      expect((result as any)[0]).not.toHaveProperty('catalog_unit_cost');
      expect((result as any)[0]).not.toHaveProperty('catalog_cost_currency');
    }
    testState.permissions.add('service:update');
    for (const result of [await listProjectMaterials(project), await tickets.listTicketMaterials(ticket)]) {
      expect(result).toMatchObject([{ catalog_unit_cost: expect.anything(), catalog_cost_currency: 'USD' }]);
      expect(Number((result as any)[0].catalog_unit_cost)).toBe(55);
    }
  });

  it('T014 persists catalog cost including null and ignores forged cost on edits', async () => {
    const { product } = await createdProduct();
    const quote = await Quote.create(trx(), TENANT, {
      client_id: CLIENT_A, title: 'Catalog cost snapshot', quote_date: '2026-12-01',
      valid_until: '2027-01-01', subtotal: 0, discount_total: 0, tax: 0, total_amount: 0,
      currency_code: 'USD', is_template: false, created_by: USER,
    });
    const input = {
      quote_id: quote.quote_id, service_id: product, description: 'Product', quantity: 1,
      unit_price: 120, is_optional: false, is_selected: true, is_recurring: false, is_discount: false,
    };
    expect(await QuoteItem.create(trx(), TENANT, input)).toMatchObject({ cost: 55, cost_currency: 'USD' });
    const created = await QuoteItem.create(trx(), TENANT, { ...input, cost: 1, cost_currency: 'EUR' });
    expect(created).toMatchObject({ cost: 55, cost_currency: 'USD' });
    expect(await QuoteItem.update(trx(), TENANT, created.quote_item_id, { cost: 1, cost_currency: 'EUR' }))
      .toMatchObject({ cost: 55, cost_currency: 'USD' });
    await trx()('service_catalog').where({ tenant: TENANT, service_id: product }).update({ cost: null, cost_currency: null });
    expect(await QuoteItem.create(trx(), TENANT, input)).toMatchObject({ cost: null, cost_currency: null });
    expect(await QuoteItem.create(trx(), TENANT, { ...input, cost: 1, cost_currency: 'EUR' }))
      .toMatchObject({ cost: null, cost_currency: null });
  });
});

describe('project billing overview record access', () => {
  beforeEach(() => {
    testState.user = { user_id: RESTRICTED, user_type: 'internal', roles: [] };
    testState.permissions = new Set(['billing:read']);
  });

  it('refuses a project the user cannot open exactly like a missing one', async () => {
    const projectA = await makeProject(CLIENT_A);
    const projectB = await makeProject(CLIENT_B);
    await seedMaterial(projectB, CLIENT_B, await makeProduct({ stock: 1 }), 250);

    const hidden = await getProjectBillingOverview(projectB);
    expect(hidden).toEqual(await getProjectBillingOverview(randomUUID()));
    expect(hidden).toMatchObject({ actionError: 'Project not found' });
    expect(hidden).not.toHaveProperty('economics');
    // The economics models read the tenant from context, which the mocked withAuth does not set.
    expect(await runWithTenant(TENANT, () => getProjectBillingOverview(projectA))).toMatchObject({ config: { currency: 'USD' }, economics: expect.anything() });
  });
});

describe('stock conflict redaction without inventory:read', () => {
  const NUMERIC_KEYS = ['free', 'onHand', 'reserved', 'held', 'requested'] as const;

  function expectRedactedConflict(result: any, expectedReason: 'on_hand' | 'held' | 'reserved', expectedOverrideable: boolean) {
    expect(result).toHaveProperty('stockConflict');
    expect(result.stockConflict).toMatchObject({
      reason: expectedReason,
      overrideable: expectedOverrideable,
    });
    for (const key of NUMERIC_KEYS) {
      expect(key in result.stockConflict).toBe(false);
    }
    expect(result.stockConflict.message).not.toMatch(/\d/);
  }

  function expectFullConflict(result: any, expectedReason: 'on_hand' | 'held' | 'reserved') {
    expect(result).toHaveProperty('stockConflict');
    expect(result.stockConflict.reason).toBe(expectedReason);
    for (const key of NUMERIC_KEYS) {
      expect(typeof result.stockConflict[key]).toBe('number');
    }
    expect(result.stockConflict.message).toMatch(/\d/);
  }

  it('redacts stock counts across project, ticket, and billing material actions without inventory:read and preserves reserved override', async () => {
    const projectA = await makeProject(CLIENT_A);
    const ticketA = await makeTicket(CLIENT_A);
    const reservedProduct = await makeProduct({ stock: 5 });
    await trx()('stock_levels')
      .where({ tenant: TENANT, service_id: reservedProduct, location_id: LOCATION })
      .update({ reserved_quantity: 4 });
    const heldProduct = await makeProduct({ stock: 5 });
    await trx()('stock_levels')
      .where({ tenant: TENANT, service_id: heldProduct, location_id: LOCATION })
      .update({ held_quantity: 4 });

    // Without inventory:read
    testState.permissions = new Set(ALL.filter((p) => p !== 'inventory:read'));

    expectRedactedConflict(
      await addProjectMaterial({ project_id: projectA, service_id: reservedProduct, quantity: 3, rate: 100, currency_code: 'USD' }),
      'reserved',
      true,
    );
    expectRedactedConflict(
      await addProjectMaterial({ project_id: projectA, service_id: heldProduct, quantity: 3, rate: 100, currency_code: 'USD' }),
      'held',
      false,
    );
    expectRedactedConflict(
      await billing.addProjectMaterial({ project_id: projectA, service_id: reservedProduct, quantity: 3, rate: 100, currency_code: 'USD' }),
      'reserved',
      true,
    );
    expectRedactedConflict(
      await tickets.addTicketMaterial({ ticket_id: ticketA, service_id: reservedProduct, quantity: 3, rate: 100, currency_code: 'USD' }),
      'reserved',
      true,
    );
    expectRedactedConflict(
      await billing.addTicketMaterial({ ticket_id: ticketA, service_id: heldProduct, quantity: 3, rate: 100, currency_code: 'USD' }),
      'held',
      false,
    );

    // updateTicketMaterial quantity increase without inventory:read redacts actionError
    const shortProduct = await makeProduct({ stock: 2 });
    const addedTicketMat: any = await tickets.addTicketMaterial({
      ticket_id: ticketA,
      service_id: shortProduct,
      quantity: 1,
      rate: 100,
      currency_code: 'USD',
    });
    expect(addedTicketMat.ticket_material_id).toBeTruthy();
    const editRefused: any = await tickets.updateTicketMaterial(addedTicketMat.ticket_material_id, {
      quantity: 5,
      description: 'Need more',
    });
    expect(editRefused).toHaveProperty('actionError');
    expect(editRefused.actionError).not.toMatch(/\d/);

    // Reserved override retry still succeeds without inventory:read
    const overrideSuccess: any = await addProjectMaterial({
      project_id: projectA,
      service_id: reservedProduct,
      quantity: 3,
      rate: 100,
      currency_code: 'USD',
      allow_reserved_override: true,
    });
    expect(overrideSuccess.project_material_id).toBeTruthy();

    // With inventory:read: full counts and detailed messages are preserved
    testState.permissions = new Set(ALL);
    expectFullConflict(
      await addProjectMaterial({ project_id: projectA, service_id: heldProduct, quantity: 3, rate: 100, currency_code: 'USD' }),
      'held',
    );
    expectFullConflict(
      await tickets.addTicketMaterial({ ticket_id: ticketA, service_id: heldProduct, quantity: 3, rate: 100, currency_code: 'USD' }),
      'held',
    );
    const editRefusedWithRead: any = await tickets.updateTicketMaterial(addedTicketMat.ticket_material_id, {
      quantity: 5,
      description: 'Need more',
    });
    expect(editRefusedWithRead).toHaveProperty('actionError');
    expect(editRefusedWithRead.actionError).toMatch(/\d/);
  });
});
