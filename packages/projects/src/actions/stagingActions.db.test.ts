/**
 * C6 T010 (actions): staging mutations need project:update AND the record-level project read decision;
 * reads need project:read; unit pickers need inventory:read. A project the caller may not read answers
 * exactly like a missing one, and a refused call writes nothing.
 *
 * Real kernel and bundle narrowing against the isolated migrated test DB (RBAC itself is stubbed per
 * case); every case runs in a transaction that is rolled back.
 * Run from the repository root: node scripts/run-workspace-db-tests.mjs ../packages/projects/src/actions/stagingActions.db.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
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
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) =>
    testState.permissions.has(`${resource}:${action}`)),
}));
vi.mock('@alga-psa/authorization/rbac', () => ({
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) =>
    testState.permissions.has(`${resource}:${action}`)),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn(async () => undefined) }));

import { insertTestAssets } from '../../../../shared/test-utils/assetFixtures';
import { stagingContainerIdentifier } from '@alga-psa/inventory/lib';
import { projectStagingLines } from '../lib/stagingProjection';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  addProjectClientItems,
  adjustProjectStagingLine,
  createProjectStagingBox,
  getProjectStaging,
  getProjectStagingAvailability,
  installProjectStagingLines,
  listProjectStagingTasks,
  listProjectStagingUnits,
  packProjectStagingBox,
  releaseAllProjectStaging,
  reserveProjectStaging,
  stageProjectStagingLines,
  undoProjectStagingInstall,
} from './stagingActions';
import {
  createInventoryTestTenant,
  getInventoryTestDatabaseConnection,
} from '../../../inventory/src/test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();

let knex: Knex;
let TENANT: string;
let LOCATION: string;
let USER: string;
let RESTRICTED: string;
let REDACTED: string;
let ASSET_NARROWED: string;
let CLIENT_A: string;
let CLIENT_B: string;
let TYPE_ID: string;

const ALL = ['project:read', 'project:update', 'inventory:read', 'billing:create', 'asset:read'];

beforeAll(async () => {
  knex = knexLib({ client: 'pg', connection: databaseConnection, pool: { min: 1, max: 4 } });
  TENANT = await createInventoryTestTenant(knex);
  testState.tenant = TENANT;
  LOCATION = (await knex('stock_locations').where({ tenant: TENANT, is_default: true }).first()).location_id;
  USER = (await knex('users').where({ tenant: TENANT }).first()).user_id;
  CLIENT_A = (await knex('clients').where({ tenant: TENANT }).first()).client_id;
  TYPE_ID = (await knex('service_types').where({ tenant: TENANT }).first()).id;

  // Committed fixture shared by every case: a second client and a user narrowed to client A by a
  // published authorization bundle (record-level project read deny for client B's projects).
  CLIENT_B = randomUUID();
  RESTRICTED = randomUUID();
  await knex.transaction(async (trx) => {
    await trx('clients').insert({ tenant: TENANT, client_id: CLIENT_B, client_name: 'Client B', billing_cycle: 'monthly' });
    await trx('users').insert({ tenant: TENANT, user_id: RESTRICTED, username: `restricted-${RESTRICTED}`, email: `r-${RESTRICTED}@example.invalid`, hashed_password: 'x', user_type: 'internal', first_name: 'R', last_name: 'User' });
    const bundle_id = randomUUID();
    const revision_id = randomUUID();
    await trx('authorization_bundles').insert({ tenant: TENANT, bundle_id, bundle_key: `c6-${bundle_id.slice(0, 8)}`, name: 'Client A projects', is_system: false, status: 'active' });
    await trx('authorization_bundle_revisions').insert({ tenant: TENANT, revision_id, bundle_id, revision_number: 1, lifecycle_state: 'published' });
    await trx('authorization_bundles').where({ tenant: TENANT, bundle_id }).update({ published_revision_id: revision_id });
    await trx('authorization_bundle_rules').insert({
      tenant: TENANT, bundle_id, revision_id, resource_type: 'project', action: 'read', template_key: 'selected_clients',
      effect: 'narrow', config: JSON.stringify({ selectedClientIds: [CLIENT_A] }), position: 0,
    });
    await trx('authorization_bundle_assignments').insert({ tenant: TENANT, bundle_id, target_type: 'user', target_id: RESTRICTED, status: 'active' });

    // A user who may read client A's projects with their description, task names, client and budget hidden.
    REDACTED = randomUUID();
    const redactBundle = randomUUID();
    const redactRevision = randomUUID();
    await trx('users').insert({ tenant: TENANT, user_id: REDACTED, username: `redacted-${REDACTED}`, email: `d-${REDACTED}@example.invalid`, hashed_password: 'x', user_type: 'internal', first_name: 'D', last_name: 'User' });
    await trx('authorization_bundles').insert({ tenant: TENANT, bundle_id: redactBundle, bundle_key: `c6-${redactBundle.slice(0, 8)}`, name: 'Hide project details', is_system: false, status: 'active' });
    await trx('authorization_bundle_revisions').insert({ tenant: TENANT, revision_id: redactRevision, bundle_id: redactBundle, revision_number: 1, lifecycle_state: 'published' });
    await trx('authorization_bundles').where({ tenant: TENANT, bundle_id: redactBundle }).update({ published_revision_id: redactRevision });
    await trx('authorization_bundle_rules').insert({
      tenant: TENANT, bundle_id: redactBundle, revision_id: redactRevision, resource_type: 'project', action: 'read', template_key: 'selected_clients',
      effect: 'narrow', constraint_key: 'hide_sensitive_fields', position: 0,
      config: JSON.stringify({ selectedClientIds: [CLIENT_A], redactedFields: ['description', 'task_name', 'client_name', 'budgeted_hours'] }),
    });
    await trx('authorization_bundle_assignments').insert({ tenant: TENANT, bundle_id: redactBundle, target_type: 'user', target_id: REDACTED, status: 'active' });

    // A user who may read every project but whose asset read is narrowed to client A's assets.
    ASSET_NARROWED = randomUUID();
    const assetBundle = randomUUID();
    const assetRevision = randomUUID();
    await trx('users').insert({ tenant: TENANT, user_id: ASSET_NARROWED, username: `asset-narrowed-${ASSET_NARROWED}`, email: `a-${ASSET_NARROWED}@example.invalid`, hashed_password: 'x', user_type: 'internal', first_name: 'A', last_name: 'User' });
    await trx('authorization_bundles').insert({ tenant: TENANT, bundle_id: assetBundle, bundle_key: `c6-${assetBundle.slice(0, 8)}`, name: 'Client A assets', is_system: false, status: 'active' });
    await trx('authorization_bundle_revisions').insert({ tenant: TENANT, revision_id: assetRevision, bundle_id: assetBundle, revision_number: 1, lifecycle_state: 'published' });
    await trx('authorization_bundles').where({ tenant: TENANT, bundle_id: assetBundle }).update({ published_revision_id: assetRevision });
    await trx('authorization_bundle_rules').insert({
      tenant: TENANT, bundle_id: assetBundle, revision_id: assetRevision, resource_type: 'asset', action: 'read', template_key: 'selected_clients',
      effect: 'narrow', config: JSON.stringify({ selectedClientIds: [CLIENT_A] }), position: 0,
    });
    await trx('authorization_bundle_assignments').insert({ tenant: TENANT, bundle_id: assetBundle, target_type: 'user', target_id: ASSET_NARROWED, status: 'active' });
  });
});

beforeEach(async () => {
  testState.trx = await knex.transaction();
  testState.user = { user_id: USER, user_type: 'internal', roles: [] };
  testState.permissions = new Set(ALL);
});

afterEach(async () => {
  await testState.trx?.rollback();
  testState.trx = null;
});

afterAll(async () => {
  await knex?.destroy();
});

const trx = (): Knex.Transaction => testState.trx;

async function makeProject(clientId: string): Promise<string> {
  const status = (await trx()('statuses').where({ tenant: TENANT }).first()).status_id;
  const n = randomUUID().slice(0, 8);
  const [p] = await trx()('projects')
    .insert({ tenant: TENANT, project_name: `ZZ C6 ${n}`, client_id: clientId, status, wbs_code: n, project_number: `AZ-${n}` })
    .returning('project_id');
  return p.project_id;
}

async function makeProduct(onHand: number): Promise<string> {
  const label = `c6-act-${randomUUID().slice(0, 8)}`;
  const [svc] = await trx()('service_catalog')
    .insert({ tenant: TENANT, service_name: `ZZ ${label}`, sku: label, item_kind: 'product', billing_method: 'per_unit', default_rate: 100, is_active: true, custom_service_type_id: TYPE_ID })
    .returning('service_id');
  await trx()('product_inventory_settings').insert({ tenant: TENANT, service_id: svc.service_id, track_stock: true, is_serialized: false, cost_currency: 'USD', default_location_id: LOCATION });
  await trx()('stock_levels').insert({ tenant: TENANT, service_id: svc.service_id, location_id: LOCATION, quantity_on_hand: onHand, reserved_quantity: 0, held_quantity: 0 });
  return svc.service_id;
}

const count = async (table: string, where: Record<string, unknown>) =>
  Number((await trx()(table).where({ tenant: TENANT, ...where }).count<{ c: string }>('* as c').first())?.c ?? 0);

describe('staging actions: RBAC and record-level authorization', () => {
  it('mutations need project:update; a refused call writes nothing', async () => {
    const projectId = await makeProject(CLIENT_A);
    const svc = await makeProduct(5);
    testState.permissions = new Set(['project:read', 'inventory:read']);
    const results = [
      await reserveProjectStaging({ project_id: projectId, service_id: svc, quantity: 1, currency_code: 'USD' }),
      await createProjectStagingBox(projectId, {}),
      await releaseAllProjectStaging(projectId),
    ];
    for (const result of results) expect(isActionPermissionError(result)).toBe(true);
    expect(await count('project_staging_lines', { project_id: projectId })).toBe(0);
    expect(await count('staging_containers', { project_id: projectId })).toBe(0);
    // Read is still allowed.
    const state: any = await getProjectStaging(projectId);
    expect(state).toMatchObject({ lines: [], containers: [], canUpdate: false, canReadInventory: true, canReadAssets: false });
  });

  it('reads need project:read', async () => {
    const projectId = await makeProject(CLIENT_A);
    testState.permissions = new Set(['project:update']);
    expect(isActionPermissionError(await getProjectStaging(projectId))).toBe(true);
  });

  it('a project outside the caller’s record-level scope reads exactly like a missing project, and nothing is written', async () => {
    const projectB = await makeProject(CLIENT_B);
    const projectA = await makeProject(CLIENT_A);
    const svc = await makeProduct(5);
    testState.user = { user_id: RESTRICTED, user_type: 'internal', roles: [] };

    const forbidden = await reserveProjectStaging({ project_id: projectB, service_id: svc, quantity: 1, currency_code: 'USD' });
    const missing = await reserveProjectStaging({ project_id: randomUUID(), service_id: svc, quantity: 1, currency_code: 'USD' });
    expect(isActionMessageError(forbidden)).toBe(true);
    expect(forbidden).toEqual(missing);
    expect(await getProjectStaging(projectB)).toEqual(await getProjectStaging(randomUUID()));
    expect(await createProjectStagingBox(projectB, {})).toEqual(missing);
    expect(await count('project_staging_lines', { project_id: projectB })).toBe(0);
    expect(await count('staging_containers', { project_id: projectB })).toBe(0);
    expect(Number((await trx()('stock_levels').where({ tenant: TENANT, service_id: svc }).first()).reserved_quantity)).toBe(0);

    // The same user can work on client A's project.
    const ok: any = await reserveProjectStaging({ project_id: projectA, service_id: svc, quantity: 2, currency_code: 'USD' });
    expect(Array.isArray(ok)).toBe(true);
  });

  it('lines and boxes are only reachable through their own project', async () => {
    const projectA = await makeProject(CLIENT_A);
    const projectB = await makeProject(CLIENT_A);
    const svc = await makeProduct(5);
    const [line]: any = await reserveProjectStaging({ project_id: projectA, service_id: svc, quantity: 2, currency_code: 'USD' });
    const boxB: any = await createProjectStagingBox(projectB, {});

    const viaOtherProject = await stageProjectStagingLines(projectB, [line.staging_line_id]);
    expect(isActionMessageError(viaOtherProject)).toBe(true);
    const install = await installProjectStagingLines(projectB, [line.staging_line_id]);
    expect(isActionMessageError(install)).toBe(true);
    const pack = await packProjectStagingBox(projectA, boxB.container_id, [{ staging_line_id: line.staging_line_id }]);
    expect(isActionMessageError(pack)).toBe(true);
    const after = await trx()('project_staging_lines').where({ tenant: TENANT, staging_line_id: line.staging_line_id }).first();
    expect(after.status).toBe('reserved');
    expect(await count('project_materials', { project_id: projectA })).toBe(0);
  });

  it('the unit picker needs inventory:read', async () => {
    const projectId = await makeProject(CLIENT_A);
    const svc = await makeProduct(0);
    testState.permissions = new Set(['project:read', 'project:update']);
    expect(await listProjectStagingUnits(projectId, svc)).toEqual([]);
    const pick = await reserveProjectStaging({ project_id: projectId, service_id: svc, quantity: 1, unit_ids: [randomUUID()], currency_code: 'USD' });
    expect(isActionPermissionError(pick)).toBe(true);
  });
});

describe('staging actions: fields hidden by the project read decision', () => {
  it('hides the task name and client on tasks, lines, boxes and box contents, and keeps the item details', async () => {
    const projectId = await makeProject(CLIENT_A);
    const phaseId = randomUUID();
    const taskId = randomUUID();
    const taskName = `Private task ${taskId}`;
    await trx()('project_phases').insert({ tenant: TENANT, phase_id: phaseId, project_id: projectId, phase_name: 'Visible phase', status: 'open', order_number: 1, wbs_code: '1' });
    await trx()('project_tasks').insert({ tenant: TENANT, task_id: taskId, phase_id: phaseId, task_name: taskName, wbs_code: '1.1' });
    const [line]: any = await addProjectClientItems(projectId, { task_id: taskId, items: [{ kind: 'client_item', description: 'Rack rails' }] });
    const box: any = await createProjectStagingBox(projectId, { task_id: taskId, name: 'Box one' });
    await stageProjectStagingLines(projectId, [line.staging_line_id]);
    const packed = await packProjectStagingBox(projectId, box.container_id, [{ staging_line_id: line.staging_line_id }]);
    expect(Array.isArray(packed)).toBe(true);
    const clientName = (await trx()('clients').where({ tenant: TENANT, client_id: CLIENT_A }).first()).client_name;

    const read = async () => ({ state: await getProjectStaging(projectId) as any, tasks: await listProjectStagingTasks(projectId) as any });
    const before = await read();
    expect(before.tasks).toEqual([{ task_id: taskId, task_name: taskName, phase_name: 'Visible phase' }]);
    expect(before.state.containers[0]).toMatchObject({ client_id: CLIENT_A, client_name: clientName, task_name: taskName });

    testState.user = { user_id: REDACTED, user_type: 'internal', roles: [] };
    const hidden = await read();
    expect(hidden.tasks).toEqual([{ task_id: taskId, phase_name: 'Visible phase' }]);
    const serialized = JSON.stringify(hidden);
    for (const value of [taskName, clientName, CLIENT_A]) expect(serialized).not.toContain(value);
    const { state } = hidden;
    expect(state.lines[0]).toMatchObject({ description: 'Rack rails', status: before.state.lines[0].status, quantity: 1 });
    expect(state.containers[0]).toMatchObject({
      name: 'Box one', identifier: before.state.containers[0].identifier, project_name: before.state.containers[0].project_name,
      status: before.state.containers[0].status, members: [{ description: 'Rack rails', quantity: 1 }],
    });

    // The next read by an unrestricted user is complete again.
    testState.user = { user_id: USER, user_type: 'internal', roles: [] };
    expect(await read()).toEqual(before);
  });
});

describe('staging actions: custody box identifier follows the project number projection', () => {
  it('a packed client asset shows its box identifier only when the project number is visible', async () => {
    testState.permissions = new Set([...ALL, 'asset:update']);
    const projectId = await makeProject(CLIENT_A);
    const number = (await trx()('projects').where({ tenant: TENANT, project_id: projectId }).first('project_number')).project_number as string;
    const [asset] = await insertTestAssets(trx(), { tenant: TENANT, asset_tag: `CU-${randomUUID().slice(0, 6)}`, name: 'Client firewall', status: 'active', client_id: CLIENT_A, asset_type: 'unknown' });
    const [line]: any = await addProjectClientItems(projectId, { items: [{ kind: 'client_asset', asset_id: asset.asset_id }] });
    const box: any = await createProjectStagingBox(projectId, { name: 'Box one' });
    await stageProjectStagingLines(projectId, [line.staging_line_id]);
    const packed = await packProjectStagingBox(projectId, box.container_id, [{ staging_line_id: line.staging_line_id }]);
    expect(Array.isArray(packed)).toBe(true);
    const identifier = stagingContainerIdentifier(number, box.sequence);
    const state: any = await getProjectStaging(projectId);
    const custodyBin = (lines: any[]) => lines.find((l) => l.staging_line_id === line.staging_line_id).custody_bin as string | null;

    // The full projection sees the identifier, which embeds the project number.
    expect(custodyBin(state.lines)).toContain(number);
    expect(custodyBin(state.lines)).toContain(identifier);
    for (const visible of [[], ['task_name', 'client_name']]) expect(custodyBin(projectStagingLines(state.lines, visible))).toBe(identifier);

    // With the project number outside the projection, the identifier is not shown, whichever form hides it.
    const hidden = projectStagingLines(state.lines, ['project.*']);
    expect(custodyBin(hidden)).toBeNull();
    expect(JSON.stringify(hidden)).not.toContain(number);
  });

  it('the caller who hides only task and client fields still sees the identifier through the action', async () => {
    testState.permissions = new Set([...ALL, 'asset:update']);
    const projectId = await makeProject(CLIENT_A);
    const number = (await trx()('projects').where({ tenant: TENANT, project_id: projectId }).first('project_number')).project_number as string;
    const [asset] = await insertTestAssets(trx(), { tenant: TENANT, asset_tag: `CU-${randomUUID().slice(0, 6)}`, name: 'Client firewall', status: 'active', client_id: CLIENT_A, asset_type: 'unknown' });
    const [line]: any = await addProjectClientItems(projectId, { items: [{ kind: 'client_asset', asset_id: asset.asset_id }] });
    const box: any = await createProjectStagingBox(projectId, { name: 'Box one' });
    await stageProjectStagingLines(projectId, [line.staging_line_id]);
    await packProjectStagingBox(projectId, box.container_id, [{ staging_line_id: line.staging_line_id }]);
    testState.user = { user_id: REDACTED, user_type: 'internal', roles: [] };
    const state: any = await getProjectStaging(projectId);
    expect(state.lines[0].custody_bin).toBe(stagingContainerIdentifier(number, box.sequence));
  });
});

describe('staging actions: custody details follow the per-asset read decision', () => {
  // An asset is staged for the project's own client; `movedTo` then reassigns it (staging is not told), which is
  // what puts it outside a reader whose asset read is narrowed to the project's client.
  async function packedClientAsset(projectId: string, label: string, movedTo?: string) {
    const [asset] = await insertTestAssets(trx(), { tenant: TENANT, asset_tag: `CV-${randomUUID().slice(0, 6)}`, name: label, status: 'active', client_id: CLIENT_A, asset_type: 'unknown' });
    const [line]: any = await addProjectClientItems(projectId, { items: [{ kind: 'client_asset', asset_id: asset.asset_id }] });
    const box: any = await createProjectStagingBox(projectId, { name: `Box ${label}` });
    await stageProjectStagingLines(projectId, [line.staging_line_id]);
    const packed = await packProjectStagingBox(projectId, box.container_id, [{ staging_line_id: line.staging_line_id }]);
    expect(Array.isArray(packed)).toBe(true);
    if (movedTo) await trx()('assets').where({ tenant: TENANT, asset_id: asset.asset_id }).update({ client_id: movedTo });
    return line.staging_line_id as string;
  }
  const lineOf = (state: any, id: string) => state.lines.find((l: any) => l.staging_line_id === id);
  const CUSTODY_FIELDS = ['custody_id', 'custody_state', 'custody_purpose', 'custody_location_name', 'custody_bin'];

  it('a reader whose asset read excludes the asset gets no custody details and custody_visible false', async () => {
    testState.permissions = new Set([...ALL, 'asset:update']);
    const projectId = await makeProject(CLIENT_A);
    const lineId = await packedClientAsset(projectId, 'Moved firewall', CLIENT_B);
    testState.user = { user_id: ASSET_NARROWED, user_type: 'internal', roles: [] };
    const state: any = await getProjectStaging(projectId);
    const line = lineOf(state, lineId);
    expect(line.custody_visible).toBe(false);
    for (const field of CUSTODY_FIELDS) expect(line[field]).toBeNull();
    expect(state.canReadAssets).toBe(true);
  });

  it('a reader whose asset read is not narrowed still gets the custody details', async () => {
    testState.permissions = new Set([...ALL, 'asset:update']);
    const projectId = await makeProject(CLIENT_A);
    const lineId = await packedClientAsset(projectId, 'Moved firewall', CLIENT_B);
    const line = lineOf(await getProjectStaging(projectId), lineId);
    expect(line.custody_visible).toBe(true);
    expect(line.custody_state).toBe('in_office');
    expect(line.custody_id).toBeTruthy();
    expect(line.custody_bin).toBeTruthy();
    expect(line).not.toHaveProperty('asset_client_id');
  });

  it('one project with a readable and an unreadable packed client asset answers each line on its own', async () => {
    testState.permissions = new Set([...ALL, 'asset:update']);
    const projectId = await makeProject(CLIENT_A);
    const readableId = await packedClientAsset(projectId, 'Own client firewall');
    const hiddenId = await packedClientAsset(projectId, 'Moved firewall', CLIENT_B);
    testState.user = { user_id: ASSET_NARROWED, user_type: 'internal', roles: [] };
    const state: any = await getProjectStaging(projectId);
    expect(lineOf(state, readableId)).toMatchObject({ custody_visible: true, custody_state: 'in_office' });
    expect(lineOf(state, readableId).custody_bin).toBeTruthy();
    const hidden = lineOf(state, hiddenId);
    expect(hidden.custody_visible).toBe(false);
    for (const field of CUSTODY_FIELDS) expect(hidden[field]).toBeNull();
  });

  it('a caller without asset:read has no custody details and custody_visible false', async () => {
    testState.permissions = new Set([...ALL, 'asset:update']);
    const projectId = await makeProject(CLIENT_A);
    const lineId = await packedClientAsset(projectId, 'Own client firewall');
    testState.permissions = new Set(ALL.filter((p) => p !== 'asset:read'));
    const state: any = await getProjectStaging(projectId);
    expect(lineOf(state, lineId).custody_visible).toBe(false);
    expect(lineOf(state, lineId).custody_state).toBeNull();
  });
});

describe('staging actions: install, availability and client-item gates (repair round)', () => {
  it('install needs billing:create; a denied install consumes nothing and creates no material', async () => {
    const projectId = await makeProject(CLIENT_A);
    const svc = await makeProduct(5);
    const [line]: any = await reserveProjectStaging({ project_id: projectId, service_id: svc, quantity: 2, currency_code: 'USD' });
    testState.permissions = new Set(['project:read', 'project:update', 'inventory:read']);

    const denied = await installProjectStagingLines(projectId, [line.staging_line_id]);
    expect(isActionPermissionError(denied)).toBe(true);

    const after = await trx()('project_staging_lines').where({ tenant: TENANT, staging_line_id: line.staging_line_id }).first();
    expect(after.status).toBe('reserved');
    const level = await trx()('stock_levels').where({ tenant: TENANT, service_id: svc, location_id: LOCATION }).first();
    expect([Number(level.quantity_on_hand), Number(level.reserved_quantity)]).toEqual([5, 2]);
    expect(await count('project_materials', { project_id: projectId })).toBe(0);
    expect(await count('stock_movements', { service_id: svc })).toBe(0);

    // With billing:create the same call installs.
    testState.permissions = new Set(ALL);
    const ok: any = await installProjectStagingLines(projectId, [line.staging_line_id]);
    expect(ok[0]).toMatchObject({ ok: true });
  });

  it('denies undo on a hidden owning project and restores inventory only on an authorized undo', async () => {
    const projectId = await makeProject(CLIENT_B);
    const serviceId = await makeProduct(5);
    const [line]: any = await reserveProjectStaging({ project_id: projectId, service_id: serviceId, quantity: 2, currency_code: 'USD' });
    const install: any = await installProjectStagingLines(projectId, [line.staging_line_id]);
    expect(install[0]).toMatchObject({ ok: true });
    const level = () => trx()('stock_levels').where({ tenant: TENANT, service_id: serviceId, location_id: LOCATION }).first();
    const before = await level();
    const initialUser = testState.user;
    testState.user = { ...initialUser, user_id: RESTRICTED };
    expect(isActionMessageError(await undoProjectStagingInstall(projectId, line.staging_line_id))).toBe(true);
    expect(await level()).toEqual(before);
    expect(await count('project_materials', { project_id: projectId })).toBe(1);
    expect(await count('stock_movements', { service_id: serviceId })).toBe(1);

    testState.user = initialUser;
    expect(await undoProjectStagingInstall(projectId, line.staging_line_id)).toMatchObject({ status: 'staged' });
    expect(await count('project_materials', { project_id: projectId })).toBe(0);
    expect(Number((await level()).quantity_on_hand)).toBe(5);
  });

  it('availability needs inventory:read', async () => {
    const projectId = await makeProject(CLIENT_A);
    const svc = await makeProduct(5);
    testState.permissions = new Set(['project:read', 'project:update']);
    expect(isActionPermissionError(await getProjectStagingAvailability(projectId, svc))).toBe(true);
    testState.permissions = new Set(ALL);
    const ok: any = await getProjectStagingAvailability(projectId, svc);
    expect(ok.locations[0]).toMatchObject({ on_hand: 5, free: 5 });
  });

  it('client items that link an asset need asset:read; the refusal names no asset and writes nothing', async () => {
    const projectId = await makeProject(CLIENT_A);
    const assetId = randomUUID();
    testState.permissions = new Set(['project:read', 'project:update']);
    const denied: any = await addProjectClientItems(projectId, { items: [{ kind: 'client_asset', asset_id: assetId }] });
    expect(isActionPermissionError(denied)).toBe(true);
    expect(JSON.stringify(denied)).not.toContain(assetId);
    expect(await count('project_staging_lines', { project_id: projectId })).toBe(0);
    // Free-text items do not need asset:read.
    const ok: any = await addProjectClientItems(projectId, { items: [{ kind: 'client_item', description: 'Rack rails' }] });
    expect(Array.isArray(ok)).toBe(true);
  });
});

describe('staging stock conflict redaction without inventory:read', () => {
  const NUMERIC_KEYS = ['free', 'onHand', 'reserved', 'held', 'requested'] as const;

  it('redacts stock counts in reserve, adjust, and install without inventory:read while preserving override and inventory:read behavior', async () => {
    const projectId = await makeProject(CLIENT_A);
    const svc = await makeProduct(4);

    // Without inventory:read: reserveProjectStaging shortfall omits counts
    testState.permissions = new Set(['project:read', 'project:update', 'billing:create']);
    const reserveConflict: any = await reserveProjectStaging({
      project_id: projectId,
      service_id: svc,
      quantity: 6,
      currency_code: 'USD',
    });
    expect(reserveConflict).toHaveProperty('stockConflict');
    expect(reserveConflict.stockConflict.reason).toBe('on_hand');
    for (const key of NUMERIC_KEYS) {
      expect(key in reserveConflict.stockConflict).toBe(false);
    }
    expect(reserveConflict.stockConflict.message).not.toMatch(/\d/);

    // Reserve 2, then adjust up to 6 -> redacted conflict
    const [line]: any = await reserveProjectStaging({
      project_id: projectId,
      service_id: svc,
      quantity: 2,
      currency_code: 'USD',
    });
    const adjustConflict: any = await adjustProjectStagingLine(projectId, line.staging_line_id, 6);
    expect(adjustConflict).toHaveProperty('stockConflict');
    for (const key of NUMERIC_KEYS) {
      expect(key in adjustConflict.stockConflict).toBe(false);
    }
    expect(adjustConflict.stockConflict.message).not.toMatch(/\d/);

    // Create a soft-reservation shortfall on install: bump reserved_quantity by another claim so free < 2
    await trx()('stock_levels')
      .where({ tenant: TENANT, service_id: svc, location_id: LOCATION })
      .update({ reserved_quantity: 5 });
    const installRefused: any = await installProjectStagingLines(projectId, [line.staging_line_id]);
    expect(Array.isArray(installRefused)).toBe(true);
    expect(installRefused[0].ok).toBe(false);
    expect(installRefused[0].stockConflict).toMatchObject({ reason: 'reserved', overrideable: true });
    for (const key of NUMERIC_KEYS) {
      expect(key in installRefused[0].stockConflict).toBe(false);
    }
    expect(installRefused[0].message).not.toMatch(/\d/);
    expect(installRefused[0].stockConflict.message).not.toMatch(/\d/);

    // With inventory:read: install refusal includes counts
    testState.permissions = new Set(ALL);
    const installRefusedWithRead: any = await installProjectStagingLines(projectId, [line.staging_line_id]);
    expect(installRefusedWithRead[0].ok).toBe(false);
    for (const key of NUMERIC_KEYS) {
      expect(typeof installRefusedWithRead[0].stockConflict[key]).toBe('number');
    }
    expect(installRefusedWithRead[0].message).toMatch(/\d/);

    // Without inventory:read: allowReservedOverride retry still succeeds
    testState.permissions = new Set(['project:read', 'project:update', 'billing:create']);
    const installOk: any = await installProjectStagingLines(projectId, [line.staging_line_id], { allowReservedOverride: true });
    expect(installOk[0]).toMatchObject({ ok: true });
  });
});
