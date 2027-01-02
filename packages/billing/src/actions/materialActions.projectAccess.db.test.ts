/**
 * Billing project material writes follow the owning project's record-level read
 * decision, on top of billing create/delete. Published bundle narrowing runs
 * against the migrated inventory database; each case rolls back its fixtures.
 * Run with scripts/run-workspace-db-tests.mjs.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import knexLib, { type Knex } from 'knex';

const testState = vi.hoisted(() => ({
  trx: null as any,
  tenant: '',
  user: { user_id: '', user_type: 'internal', roles: [] as unknown[] } as Record<string, unknown>,
  permissions: new Set<string>(),
}));

vi.mock('@alga-psa/db', async () => ({
  ...(await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db')),
  createTenantKnex: vi.fn(async () => ({ knex: testState.trx })),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) => fn(testState.user, { tenant: testState.tenant }, ...args),
}));
vi.mock('@alga-psa/authorization/rbac', () => ({
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) =>
    testState.permissions.has(`${resource}:${action}`)),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(),
  publishWorkflowEvent: vi.fn(async () => undefined),
  reviveStoredWorkflowPayload: vi.fn(() => null),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
}));

import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { addMaterial } from '@alga-psa/inventory/lib';
import { addProjectMaterial, deleteProjectMaterial } from './materialActions';
import {
  createInventoryTestTenant,
  getInventoryTestDatabaseConnection,
} from '../../../inventory/src/test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();
if (typeof databaseConnection.password === 'string' && databaseConnection.password.startsWith('/')) {
  databaseConnection.password = readFileSync(path.resolve(process.cwd(), '../secrets', path.basename(databaseConnection.password)), 'utf8').trim();
}

let knex: Knex;
let TENANT: string;
let LOCATION: string;
let USER: string;
let RESTRICTED: string;
let CLIENT_A: string;
let CLIENT_B: string;
let TYPE_ID: string;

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
    await trx('authorization_bundles').insert({ tenant: TENANT, bundle_id, bundle_key: `billing-materials-${bundle_id.slice(0, 8)}`, name: 'Client A projects', is_system: false, status: 'active' });
    await trx('authorization_bundle_revisions').insert({ tenant: TENANT, revision_id, bundle_id, revision_number: 1, lifecycle_state: 'published' });
    await trx('authorization_bundles').where({ tenant: TENANT, bundle_id }).update({ published_revision_id: revision_id });
    await trx('authorization_bundle_rules').insert({
      tenant: TENANT, bundle_id, revision_id, resource_type: 'project', action: 'read', template_key: 'selected_clients',
      effect: 'narrow', config: JSON.stringify({ selectedClientIds: [CLIENT_A] }), position: 0,
    });
    await trx('authorization_bundle_assignments').insert({ tenant: TENANT, bundle_id, target_type: 'user', target_id: RESTRICTED, status: 'active' });
  });
});

beforeEach(async () => {
  testState.trx = await knex.transaction();
  testState.user = { user_id: RESTRICTED, user_type: 'internal', roles: [] };
  // Billing staff: no project update permission.
  testState.permissions = new Set(['billing:create', 'billing:delete']);
});
afterEach(async () => {
  await testState.trx?.rollback();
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

async function makeProduct(stock: number): Promise<string> {
  const suffix = randomUUID().slice(0, 8);
  const [service] = await trx()('service_catalog').insert({ tenant: TENANT, service_name: `Material product ${suffix}`, sku: suffix, item_kind: 'product', billing_method: 'per_unit', default_rate: 100, is_active: true, custom_service_type_id: TYPE_ID }).returning('service_id');
  await trx()('product_inventory_settings').insert({ tenant: TENANT, service_id: service.service_id, track_stock: true, is_serialized: false, creates_asset_on_delivery: false, cost_currency: 'USD', default_location_id: LOCATION });
  await trx()('stock_levels').insert({ tenant: TENANT, service_id: service.service_id, location_id: LOCATION, quantity_on_hand: stock, reserved_quantity: 0, held_quantity: 0 });
  return service.service_id;
}

const consume = async (projectId: string, clientId: string, serviceId: string): Promise<string> => {
  const material: any = await addMaterial(trx(), TENANT, {
    parent_type: 'project', parent_id: projectId, client_id: clientId, service_id: serviceId,
    quantity: 2, rate: 321, currency_code: 'USD',
  }, USER);
  return material.project_material_id;
};

/** Every material, stock and billing row a material write could touch. */
async function rows(serviceId: string) {
  const read = (table: string, where: Record<string, unknown>, order: string) =>
    trx()(table).where({ tenant: TENANT, ...where }).orderBy(order).select('*');
  return {
    materials: await read('project_materials', { service_id: serviceId }, 'project_material_id'),
    levels: await read('stock_levels', { service_id: serviceId }, 'location_id'),
    movements: await read('stock_movements', { service_id: serviceId }, 'movement_id'),
    billingConfigs: await read('project_billing_configs', {}, 'config_id'),
    billingEntries: await read('project_billing_schedule_entries', {}, 'schedule_entry_id'),
  };
}

const input = (projectId: string, clientId: string, serviceId: string) =>
  ({ project_id: projectId, client_id: clientId, service_id: serviceId, quantity: 2, rate: 100, currency_code: 'USD' });

describe('billing project material writes follow project record access', () => {
  it('adds a material on a readable project without project update permission', async () => {
    const project = await makeProject(CLIENT_A);
    const product = await makeProduct(5);

    const result: any = await addProjectMaterial(input(project, CLIENT_A, product));

    expect(isActionPermissionError(result)).toBe(false);
    const after = await rows(product);
    expect(after.materials.map((row) => row.project_material_id)).toEqual([result.project_material_id]);
    expect(Number(after.levels[0].quantity_on_hand)).toBe(3);
  });

  it('refuses adding to a project the caller cannot read and leaves rows unchanged', async () => {
    const project = await makeProject(CLIENT_B);
    const product = await makeProduct(5);
    const before = await rows(product);

    const result = await addProjectMaterial(input(project, CLIENT_B, product));

    expect(isActionPermissionError(result)).toBe(true);
    expect(await rows(product)).toEqual(before);
  });

  it('deletes a material on a readable project and restores its stock', async () => {
    const project = await makeProject(CLIENT_A);
    const product = await makeProduct(5);
    const materialId = await consume(project, CLIENT_A, product);

    expect(await deleteProjectMaterial(materialId)).toBeUndefined();

    const after = await rows(product);
    expect(after.materials).toEqual([]);
    expect(Number(after.levels[0].quantity_on_hand)).toBe(5);
  });

  it('refuses deleting a material of a project the caller cannot read and leaves rows unchanged', async () => {
    const project = await makeProject(CLIENT_B);
    const product = await makeProduct(5);
    const materialId = await consume(project, CLIENT_B, product);
    const before = await rows(product);

    const result = await deleteProjectMaterial(materialId);

    expect(isActionPermissionError(result)).toBe(true);
    expect(await rows(product)).toEqual(before);
  });

  it('answers an unknown material the same way as a refused one', async () => {
    expect(isActionPermissionError(await deleteProjectMaterial(randomUUID()))).toBe(true);
  });

  it.each([
    ['create', () => addProjectMaterial(input(randomUUID(), CLIENT_A, randomUUID()))],
    ['delete', () => deleteProjectMaterial(randomUUID())],
  ])('still requires billing %s permission', async (action, write) => {
    testState.permissions.delete(`billing:${action}`);
    expect(await write()).toMatchObject({ permissionError: `Permission denied: billing ${action} required` });
  });
});
