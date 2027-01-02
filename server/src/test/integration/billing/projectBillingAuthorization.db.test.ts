/**
 * Project billing server actions combine coarse RBAC with record-level project
 * authorization. Published bundle narrowing (client-scope and owner/assignee rules)
 * is exercised against the migrated DB; each case rolls back its mutations.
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
  publishedEvents: [] as Array<{ eventType: string; payload: unknown }>,
}));

vi.mock('@alga-psa/db', async () => ({
  ...(await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db')),
  createTenantKnex: vi.fn(async () => ({ knex: testState.trx, tenant: testState.tenant })),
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
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async (event: { eventType: string; payload: unknown }) => {
    testState.publishedEvents.push({ eventType: event.eventType, payload: event.payload });
  }),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

import {
  createProjectBillingConfig,
  deletePhaseRateOverride,
  deleteProjectBillingConfig,
  getProjectBillingOverview,
  recalculateProjectTotalFromSchedule,
  updateProjectBillingConfig,
  upsertPhaseRateOverride,
} from '@alga-psa/billing/actions/projectBillingConfigActions';
import {
  approveAndInvoiceNow,
  approveScheduleEntry,
  bulkApproveEntries,
  bulkHoldEntries,
  cancelScheduleEntry,
  createScheduleEntry,
  deleteScheduleEntry,
  getReadyEntryCount,
  holdScheduleEntry,
  listReadyScheduleEntries,
  markEntryReady,
  releaseScheduleEntryHold,
  unapproveScheduleEntry,
  updateScheduleEntry,
} from '@alga-psa/billing/actions/projectBillingScheduleActions';
import {
  getProjectPaymentWarning,
  getProjectTaskPaymentWarning,
} from '@alga-psa/billing/actions/projectBillingWarningActions';
import {
  createSeparateProjectProductInvoices,
  generateProjectInvoice,
  getSeparateProjectProductInvoiceReview,
} from '@alga-psa/billing/actions/invoiceGeneration';
import {
  assignProjectBillingProfile,
  getProjectBillingProfileId,
} from '@alga-psa/billing/actions/billingProfileActions';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { runWithTenant } from '@alga-psa/db';
import {
  createInventoryTestTenant,
  getInventoryTestDatabaseConnection,
} from '../../../../../packages/inventory/src/test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();
if (typeof databaseConnection.password === 'string' && databaseConnection.password.startsWith('/')) {
  databaseConnection.password = readFileSync(
    path.resolve(process.cwd(), '../secrets', path.basename(databaseConnection.password)),
    'utf8',
  ).trim();
}

let knex: Knex;
let TENANT: string;
let UNRESTRICTED_USER: string;
let RESTRICTED_USER: string;
let OWNER_RESTRICTED_USER: string;
let UPDATE_RESTRICTED_USER: string;
let CLIENT_A: string;
let CLIENT_B: string;
let SERVICE_ID: string;
let PRODUCT_ID: string;
let TYPE_ID: string;

const BILLING_STAFF_PERMS = [
  'billing:read',
  'billing:update',
  'invoice:create',
  'invoice:generate',
  'project:read',
];

const trx = (): Knex.Transaction => testState.trx;

function actionErrorText(result: unknown): string | null {
  if (isActionMessageError(result)) return result.actionError;
  if (isActionPermissionError(result)) return result.permissionError;
  return null;
}

async function seedBundle(
  db: Knex.Transaction,
  userId: string,
  name: string,
  rules: Array<{ resource_type: string; action: string; template_key: string; config: Record<string, unknown> }>,
): Promise<void> {
  const bundle_id = randomUUID();
  const revision_id = randomUUID();
  await db('authorization_bundles').insert({
    tenant: TENANT,
    bundle_id,
    bundle_key: `pb-${bundle_id.slice(0, 8)}`,
    name,
    is_system: false,
    status: 'active',
  });
  await db('authorization_bundle_revisions').insert({
    tenant: TENANT,
    revision_id,
    bundle_id,
    revision_number: 1,
    lifecycle_state: 'published',
  });
  await db('authorization_bundles')
    .where({ tenant: TENANT, bundle_id })
    .update({ published_revision_id: revision_id });
  await db('authorization_bundle_rules').insert(rules.map((rule, position) => ({
    tenant: TENANT,
    bundle_id,
    revision_id,
    resource_type: rule.resource_type,
    action: rule.action,
    template_key: rule.template_key,
    effect: 'narrow',
    config: JSON.stringify(rule.config),
    position,
  })));
  await db('authorization_bundle_assignments').insert({
    tenant: TENANT,
    bundle_id,
    target_type: 'user',
    target_id: userId,
    status: 'active',
  });
}

async function makeProject(
  clientId: string,
  options: { assignedTo?: string | null; billingProfileId?: string | null } = {},
): Promise<string> {
  const status = (await trx()('statuses').where({ tenant: TENANT }).first()).status_id;
  const suffix = randomUUID().slice(0, 8);
  const [project] = await trx()('projects').insert({
    tenant: TENANT,
    project_name: `Billing Project ${suffix}`,
    client_id: clientId,
    status,
    wbs_code: suffix,
    project_number: `PB-${suffix}`,
    assigned_to: options.assignedTo ?? null,
    billing_profile_id: options.billingProfileId ?? null,
  }).returning('project_id');
  return project.project_id;
}

async function makePhase(projectId: string, name = 'Phase 1'): Promise<string> {
  const status = (await trx()('statuses').where({ tenant: TENANT }).first()).status_id;
  const [phase] = await trx()('project_phases').insert({
    tenant: TENANT,
    project_id: projectId,
    phase_name: name,
    status,
    wbs_code: `PH-${randomUUID().slice(0, 6)}`,
    order_number: 1,
  }).returning('phase_id');
  return phase.phase_id;
}

async function makeTask(phaseId: string, name = 'Task 1'): Promise<string> {
  const statusId = (await trx()('statuses').where({ tenant: TENANT }).first()).status_id;
  const [task] = await trx()('project_tasks').insert({
    tenant: TENANT,
    phase_id: phaseId,
    task_name: name,
    status_id: statusId,
    wbs_code: `TK-${randomUUID().slice(0, 6)}`,
  }).returning('task_id');
  return task.task_id;
}

async function makeBillingConfig(
  projectId: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const [config] = await trx()('project_billing_configs').insert({
    tenant: TENANT,
    project_id: projectId,
    billing_model: 'fixed_price',
    total_price: 10000,
    currency: 'USD',
    invoice_mode: 'standalone',
    ...overrides,
  }).returning('config_id');
  return config.config_id;
}

async function makeScheduleEntry(
  configId: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const [entry] = await trx()('project_billing_schedule_entries').insert({
    tenant: TENANT,
    config_id: configId,
    entry_type: 'milestone',
    description: `Milestone ${randomUUID().slice(0, 6)}`,
    amount: 10000,
    trigger_type: 'manual',
    status: 'pending',
    display_order: 0,
    ...overrides,
  }).returning('schedule_entry_id');
  return entry.schedule_entry_id;
}

async function makeInvoice(clientId: string, status = 'sent'): Promise<string> {
  const [invoice] = await trx()('invoices').insert({
    tenant: TENANT,
    client_id: clientId,
    invoice_number: `INV-${randomUUID().slice(0, 8)}`,
    invoice_date: '2026-07-01',
    due_date: '2026-07-31',
    billing_period_start: '2026-07-01',
    billing_period_end: '2026-07-31',
    status,
    subtotal: 5000,
    tax: 0,
    total_amount: 5000,
    currency_code: 'USD',
  }).returning('invoice_id');
  return invoice.invoice_id;
}

async function makeBillingProfile(clientId: string, name = 'Main Profile'): Promise<string> {
  const [profile] = await trx()('client_billing_profiles').insert({
    tenant: TENANT,
    client_id: clientId,
    name,
    is_default: true,
    billing_cycle: 'monthly',
  }).returning('billing_profile_id');
  return profile.billing_profile_id;
}

beforeAll(async () => {
  knex = knexLib({ client: 'pg', connection: databaseConnection, pool: { min: 1, max: 4 } });
  TENANT = await createInventoryTestTenant(knex);
  testState.tenant = TENANT;

  UNRESTRICTED_USER = (await knex('users').where({ tenant: TENANT }).first()).user_id;
  CLIENT_A = (await knex('clients').where({ tenant: TENANT }).first()).client_id;
  TYPE_ID = (await knex('service_types').where({ tenant: TENANT }).first()).id;
  SERVICE_ID = (await knex('service_catalog').where({ tenant: TENANT }).first()).service_id;

  CLIENT_B = randomUUID();
  RESTRICTED_USER = randomUUID();
  OWNER_RESTRICTED_USER = randomUUID();
  UPDATE_RESTRICTED_USER = randomUUID();
  PRODUCT_ID = randomUUID();

  await knex.transaction(async (setupTrx) => {
    await setupTrx('clients').where({ tenant: TENANT, client_id: CLIENT_A }).update({ default_currency_code: 'USD' });
    await setupTrx('clients').insert({
      tenant: TENANT,
      client_id: CLIENT_B,
      client_name: 'Client B',
      billing_cycle: 'monthly',
      billing_email: `client-b-${TENANT}@example.invalid`,
      default_currency_code: 'USD',
    });

    await setupTrx('service_catalog').insert({
      tenant: TENANT,
      service_id: PRODUCT_ID,
      service_name: 'Standalone Project Product',
      item_kind: 'product',
      billing_method: 'per_unit',
      default_rate: 2500,
      is_active: true,
      custom_service_type_id: TYPE_ID,
    });

    for (const [id, label] of [
      [RESTRICTED_USER, 'restricted'],
      [OWNER_RESTRICTED_USER, 'owner'],
      [UPDATE_RESTRICTED_USER, 'update-restricted'],
    ] as const) {
      await setupTrx('users').insert({
        tenant: TENANT,
        user_id: id,
        username: `pb-${label}-${id.slice(0, 8)}`,
        email: `pb-${label}-${id.slice(0, 8)}@example.invalid`,
        hashed_password: 'x',
        user_type: 'internal',
        first_name: 'Test',
        last_name: label,
      });
    }

    // Restricted user: can read CLIENT_A projects only (not CLIENT_B).
    await seedBundle(setupTrx, RESTRICTED_USER, 'Client A projects', [
      {
        resource_type: 'project',
        action: 'read',
        template_key: 'selected_clients',
        config: { selectedClientIds: [CLIENT_A] },
      },
    ]);

    // Owner-restricted user: can only read projects assigned to them.
    await seedBundle(setupTrx, OWNER_RESTRICTED_USER, 'Assigned projects only', [
      {
        resource_type: 'project',
        action: 'read',
        template_key: 'own_or_assigned',
        config: {},
      },
    ]);

    // Update-restricted user: can read CLIENT_A projects, but project:update is narrowed to CLIENT_B.
    await seedBundle(setupTrx, UPDATE_RESTRICTED_USER, 'Read A update B', [
      {
        resource_type: 'project',
        action: 'read',
        template_key: 'selected_clients',
        config: { selectedClientIds: [CLIENT_A] },
      },
      {
        resource_type: 'project',
        action: 'update',
        template_key: 'selected_clients',
        config: { selectedClientIds: [CLIENT_B] },
      },
    ]);
  });
});

beforeEach(async () => {
  testState.trx = await knex.transaction();
  testState.user = { user_id: RESTRICTED_USER, user_type: 'internal', roles: [] };
  testState.permissions = new Set(BILLING_STAFF_PERMS);
  testState.publishedEvents = [];
});

afterEach(async () => {
  if (typeof testState.trx?.rollback === 'function') await testState.trx.rollback();
  testState.trx = null;
});

afterAll(async () => {
  await knex?.destroy();
});

const withTenant = <T>(fn: () => Promise<T>): Promise<T> => runWithTenant(TENANT, fn);

describe('project billing config & phase rate override record authorization', () => {
  it('enforces project access on create, update, recalculate, and delete without requiring project:update', async () => {
    const projectA = await makeProject(CLIENT_A);
    const projectB = await makeProject(CLIENT_B);

    // createProjectBillingConfig: hidden project matches missing project error, writes nothing
    const hiddenCreate = await withTenant(() => createProjectBillingConfig({
      project_id: projectB,
      billing_model: 'fixed_price',
      total_price: 10000,
      invoice_mode: 'standalone',
    }));
    const missingCreate = await withTenant(() => createProjectBillingConfig({
      project_id: randomUUID(),
      billing_model: 'fixed_price',
      total_price: 10000,
      invoice_mode: 'standalone',
    }));
    expect(actionErrorText(hiddenCreate)).toBe('Project not found');
    expect(hiddenCreate).toEqual(missingCreate);
    expect(await trx()('project_billing_configs').where({ tenant: TENANT, project_id: projectB })).toHaveLength(0);
    expect(testState.publishedEvents).toHaveLength(0);

    // Readable project succeeds for billing staff without project:update
    const createdA = await withTenant(() => createProjectBillingConfig({
      project_id: projectA,
      billing_model: 'fixed_price',
      total_price: 10000,
      invoice_mode: 'standalone',
    }));
    expect(actionErrorText(createdA)).toBeNull();
    const configAId = (createdA as { config_id: string }).config_id;

    // Seed config + invoiced entry on restricted projectB to verify access check runs before status checks
    const configBId = await makeBillingConfig(projectB, { billing_model: 'fixed_price', total_price: 10000 });
    await makeScheduleEntry(configBId, { status: 'invoiced', amount: 4000, frozen_amount: 4000 });
    testState.publishedEvents = [];

    // updateProjectBillingConfig: hidden config returns same error as missing (not invoiced-entry error)
    const hiddenUpdate = await withTenant(() => updateProjectBillingConfig(configBId, {
      billing_model: 'time_and_materials',
    }));
    const missingUpdate = await withTenant(() => updateProjectBillingConfig(randomUUID(), {
      billing_model: 'time_and_materials',
    }));
    expect(actionErrorText(hiddenUpdate)).toBe('Project billing config not found');
    expect(hiddenUpdate).toEqual(missingUpdate);
    const configBAfterUpdate = await trx()('project_billing_configs').where({ tenant: TENANT, config_id: configBId }).first();
    expect(configBAfterUpdate.billing_model).toBe('fixed_price');

    // Readable config update succeeds
    const updatedA = await withTenant(() => updateProjectBillingConfig(configAId, { total_price: 12000 }));
    expect((updatedA as { total_price: number }).total_price).toBe(12000);

    // recalculateProjectTotalFromSchedule: hidden config (even T&M or delta mismatch) returns not-found, untouched
    const hiddenRecalc = await withTenant(() => recalculateProjectTotalFromSchedule(configBId, 6000));
    const missingRecalc = await withTenant(() => recalculateProjectTotalFromSchedule(randomUUID(), 6000));
    expect(actionErrorText(hiddenRecalc)).toBe('Project billing config not found');
    expect(hiddenRecalc).toEqual(missingRecalc);
    expect(Number((await trx()('project_billing_configs').where({ tenant: TENANT, config_id: configBId }).first()).total_price)).toBe(10000);

    // Readable config recalculate succeeds
    await makeScheduleEntry(configAId, { status: 'pending', amount: 8000 });
    const recalcA = await withTenant(() => recalculateProjectTotalFromSchedule(configAId, 4000));
    expect((recalcA as { config: { total_price: number } }).config.total_price).toBe(8000);

    // deleteProjectBillingConfig: hidden config returns not-found (not invoiced-entry error), untouched
    const hiddenDelete = await withTenant(() => deleteProjectBillingConfig(configBId));
    const missingDelete = await withTenant(() => deleteProjectBillingConfig(randomUUID()));
    expect(actionErrorText(hiddenDelete)).toBe('Project billing config not found');
    expect(hiddenDelete).toEqual(missingDelete);
    expect(await trx()('project_billing_configs').where({ tenant: TENANT, config_id: configBId }).first()).toBeDefined();

    // Readable config delete succeeds
    const deletedA = await withTenant(() => deleteProjectBillingConfig(configAId));
    expect(actionErrorText(deletedA)).toBeNull();
    expect(await trx()('project_billing_configs').where({ tenant: TENANT, config_id: configAId }).first()).toBeUndefined();
  });

  it('enforces project access on upsertPhaseRateOverride and deletePhaseRateOverride', async () => {
    const projectA = await makeProject(CLIENT_A);
    const projectB = await makeProject(CLIENT_B);
    await makeBillingConfig(projectA, { billing_model: 'time_and_materials', total_price: null });
    await makeBillingConfig(projectB, { billing_model: 'time_and_materials', total_price: null });
    const phaseA = await makePhase(projectA, 'Phase A');
    const phaseB = await makePhase(projectB, 'Phase B');

    const hiddenUpsert = await withTenant(() => upsertPhaseRateOverride({
      phase_id: phaseB,
      service_id: SERVICE_ID,
      rate: 15000,
    }));
    const missingUpsert = await withTenant(() => upsertPhaseRateOverride({
      phase_id: randomUUID(),
      service_id: SERVICE_ID,
      rate: 15000,
    }));
    expect(actionErrorText(hiddenUpsert)).toBe('Project phase not found');
    expect(hiddenUpsert).toEqual(missingUpsert);
    expect(await trx()('project_phase_rate_overrides').where({ tenant: TENANT, phase_id: phaseB })).toHaveLength(0);

    // Readable upsert succeeds without project:update
    const createdA = await withTenant(() => upsertPhaseRateOverride({
      phase_id: phaseA,
      service_id: SERVICE_ID,
      rate: 15000,
    }));
    expect(actionErrorText(createdA)).toBeNull();
    const overrideAId = (createdA as { rate_override_id: string }).rate_override_id;

    // Seed override on hidden phaseB
    const [overrideB] = await trx()('project_phase_rate_overrides').insert({
      tenant: TENANT,
      phase_id: phaseB,
      service_id: SERVICE_ID,
      rate: 18000,
    }).returning('rate_override_id');

    const hiddenDelete = await withTenant(() => deletePhaseRateOverride(overrideB.rate_override_id));
    const missingDelete = await withTenant(() => deletePhaseRateOverride(randomUUID()));
    expect(actionErrorText(hiddenDelete)).toBe('Project phase rate override not found');
    expect(hiddenDelete).toEqual(missingDelete);
    expect(await trx()('project_phase_rate_overrides').where({ tenant: TENANT, rate_override_id: overrideB.rate_override_id }).first()).toBeDefined();

    // Readable delete succeeds
    const deletedA = await withTenant(() => deletePhaseRateOverride(overrideAId));
    expect(actionErrorText(deletedA)).toBeNull();
    expect(await trx()('project_phase_rate_overrides').where({ tenant: TENANT, rate_override_id: overrideAId }).first()).toBeUndefined();
  });
});

describe('project billing schedule actions, bulk actions, lists & counts authorization', () => {
  it('enforces project access on create, update, delete, markReady, approve, unapprove, hold, release, cancel, and approveAndInvoiceNow', async () => {
    const projectA = await makeProject(CLIENT_A);
    const projectB = await makeProject(CLIENT_B);
    const configA = await makeBillingConfig(projectA, { billing_model: 'fixed_price', total_price: 10000, invoice_mode: 'standalone' });
    const configB = await makeBillingConfig(projectB, { billing_model: 'fixed_price', total_price: 10000, invoice_mode: 'recurring' });

    // createScheduleEntry
    const hiddenCreate = await withTenant(() => createScheduleEntry(configB, {
      entry_type: 'milestone',
      description: 'Hidden entry',
      amount: 5000,
      trigger_type: 'manual',
    }));
    const missingCreate = await withTenant(() => createScheduleEntry(randomUUID(), {
      entry_type: 'milestone',
      description: 'Missing config entry',
      amount: 5000,
      trigger_type: 'manual',
    }));
    expect(actionErrorText(hiddenCreate)).toBe('Project billing config not found');
    expect(hiddenCreate).toEqual(missingCreate);
    expect(await trx()('project_billing_schedule_entries').where({ tenant: TENANT, config_id: configB })).toHaveLength(0);

    // Readable create succeeds
    const createdA = await withTenant(() => createScheduleEntry(configA, {
      entry_type: 'milestone',
      description: 'Visible entry',
      amount: 10000,
      trigger_type: 'manual',
    }));
    expect(actionErrorText(createdA)).toBeNull();
    const entryA = (createdA as { entry: { schedule_entry_id: string } }).entry.schedule_entry_id;

    // Seed hidden entries in various statuses + linked product to test cancelScheduleEntry ordering
    const hiddenPending = await makeScheduleEntry(configB, { status: 'pending', amount: 3000 });
    const hiddenReady = await makeScheduleEntry(configB, { status: 'ready', amount: 3000, ready_at: new Date().toISOString() });
    const hiddenApproved = await makeScheduleEntry(configB, { status: 'approved', amount: 2000, frozen_amount: 2000 });
    const hiddenHeld = await makeScheduleEntry(configB, { status: 'held', amount: 2000, hold_reason: 'Hold' });
    const [linkedMaterial] = await trx()('project_materials').insert({
      tenant: TENANT,
      project_id: projectB,
      client_id: CLIENT_B,
      service_id: PRODUCT_ID,
      quantity: 1,
      rate: 2500,
      currency_code: 'USD',
      billing_destination: 'schedule_entry',
      billing_schedule_entry_id: hiddenPending,
      is_billed: false,
    }).returning('project_material_id');

    const missingId = randomUUID();
    const checks: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
      ['updateScheduleEntry', () => updateScheduleEntry(hiddenPending, { description: 'X' }), () => updateScheduleEntry(missingId, { description: 'X' })],
      ['deleteScheduleEntry', () => deleteScheduleEntry(hiddenPending), () => deleteScheduleEntry(missingId)],
      ['markEntryReady', () => markEntryReady(hiddenPending), () => markEntryReady(missingId)],
      ['approveScheduleEntry', () => approveScheduleEntry(hiddenReady), () => approveScheduleEntry(missingId)],
      ['unapproveScheduleEntry', () => unapproveScheduleEntry(hiddenApproved), () => unapproveScheduleEntry(missingId)],
      ['approveAndInvoiceNow', () => approveAndInvoiceNow(hiddenReady), () => approveAndInvoiceNow(missingId)],
      ['holdScheduleEntry', () => holdScheduleEntry(hiddenReady, 'Paused'), () => holdScheduleEntry(missingId, 'Paused')],
      ['releaseScheduleEntryHold', () => releaseScheduleEntryHold(hiddenHeld), () => releaseScheduleEntryHold(missingId)],
      ['cancelScheduleEntry', () => cancelScheduleEntry(hiddenPending), () => cancelScheduleEntry(missingId)],
    ];

    testState.publishedEvents = [];
    for (const [name, hiddenCall, missingCall] of checks) {
      const hiddenRes = await withTenant(hiddenCall);
      const missingRes = await withTenant(missingCall);
      expect(actionErrorText(hiddenRes), name).toBe('Project billing schedule entry not found');
      expect(hiddenRes, name).toEqual(missingRes);
    }
    expect(testState.publishedEvents).toHaveLength(0);

    // Verify zero DB mutations on hidden entries, linked material, and invoices
    expect((await trx()('project_billing_schedule_entries').where({ tenant: TENANT, schedule_entry_id: hiddenPending }).first()).status).toBe('pending');
    expect((await trx()('project_billing_schedule_entries').where({ tenant: TENANT, schedule_entry_id: hiddenReady }).first()).status).toBe('ready');
    expect((await trx()('project_billing_schedule_entries').where({ tenant: TENANT, schedule_entry_id: hiddenApproved }).first()).status).toBe('approved');
    expect((await trx()('project_billing_schedule_entries').where({ tenant: TENANT, schedule_entry_id: hiddenHeld }).first()).status).toBe('held');
    const matAfter = await trx()('project_materials').where({ tenant: TENANT, project_material_id: linkedMaterial.project_material_id }).first();
    expect(matAfter.billing_destination).toBe('schedule_entry');
    expect(matAfter.billing_schedule_entry_id).toBe(hiddenPending);
    expect(await trx()('invoices').where({ tenant: TENANT, client_id: CLIENT_B })).toHaveLength(0);

    // Readable schedule transitions succeed without project:update
    expect((await withTenant(() => updateScheduleEntry(entryA, { description: 'Renamed' })) as { description: string }).description).toBe('Renamed');
    expect((await withTenant(() => markEntryReady(entryA)) as { status: string }).status).toBe('ready');
    expect((await withTenant(() => holdScheduleEntry(entryA, 'Review')) as { status: string }).status).toBe('held');
    expect((await withTenant(() => releaseScheduleEntryHold(entryA)) as { status: string }).status).toBe('ready');
    expect((await withTenant(() => approveScheduleEntry(entryA)) as { entry: { status: string } }).entry.status).toBe('approved');
    expect((await withTenant(() => unapproveScheduleEntry(entryA)) as { status: string }).status).toBe('ready');
    expect((await withTenant(() => cancelScheduleEntry(entryA)) as { status: string }).status).toBe('canceled');
    expect(actionErrorText(await withTenant(() => deleteScheduleEntry(entryA)))).toBeNull();
  });

  it('handles mixed batches in bulkApproveEntries and bulkHoldEntries without mutating hidden entries', async () => {
    const projectA = await makeProject(CLIENT_A);
    const projectB = await makeProject(CLIENT_B);
    const configA = await makeBillingConfig(projectA, { total_price: 20000 });
    const configB = await makeBillingConfig(projectB, { total_price: 20000 });

    const visibleForApprove = await makeScheduleEntry(configA, { status: 'ready', amount: 10000, display_order: 0, ready_at: new Date().toISOString() });
    const visibleForHold = await makeScheduleEntry(configA, { status: 'ready', amount: 10000, display_order: 1, ready_at: new Date().toISOString() });
    const hiddenEntry = await makeScheduleEntry(configB, { status: 'ready', amount: 20000, display_order: 0, ready_at: new Date().toISOString() });
    const missingId = randomUUID();

    const approveResult = await withTenant(() => bulkApproveEntries([visibleForApprove, hiddenEntry, missingId])) as {
      approved: string[];
      failed: Array<{ id: string; error: string }>;
    };
    expect(approveResult.approved).toEqual([visibleForApprove]);
    expect(approveResult.failed).toEqual([
      { id: hiddenEntry, error: 'Project billing schedule entry not found' },
      { id: missingId, error: 'Project billing schedule entry not found' },
    ]);
    expect((await trx()('project_billing_schedule_entries').where({ tenant: TENANT, schedule_entry_id: hiddenEntry }).first()).status).toBe('ready');

    const holdResult = await withTenant(() => bulkHoldEntries([visibleForHold, hiddenEntry, missingId], 'Wait')) as {
      held: string[];
      failed: Array<{ id: string; error: string }>;
    };
    expect(holdResult.held).toEqual([visibleForHold]);
    expect(holdResult.failed).toEqual([
      { id: hiddenEntry, error: 'Project billing schedule entry not found' },
      { id: missingId, error: 'Project billing schedule entry not found' },
    ]);
    expect((await trx()('project_billing_schedule_entries').where({ tenant: TENANT, schedule_entry_id: hiddenEntry }).first()).status).toBe('ready');
  });

  it('filters listReadyScheduleEntries and getReadyEntryCount by client and owner/assignee rules and omits assigned_to from ReadyQueueRow', async () => {
    const projectA = await makeProject(CLIENT_A, { assignedTo: OWNER_RESTRICTED_USER });
    const projectAUnassigned = await makeProject(CLIENT_A, { assignedTo: UNRESTRICTED_USER });
    const projectB = await makeProject(CLIENT_B, { assignedTo: RESTRICTED_USER });

    const cfgA = await makeBillingConfig(projectA, { total_price: 5000 });
    const cfgA2 = await makeBillingConfig(projectAUnassigned, { total_price: 5000 });
    const cfgB = await makeBillingConfig(projectB, { total_price: 5000 });

    const entryA = await makeScheduleEntry(cfgA, { status: 'ready', amount: 5000, ready_at: new Date().toISOString() });
    const entryA2 = await makeScheduleEntry(cfgA2, { status: 'ready', amount: 5000, ready_at: new Date().toISOString() });
    const entryB = await makeScheduleEntry(cfgB, { status: 'ready', amount: 5000, ready_at: new Date().toISOString() });

    // Client-restricted user sees both CLIENT_A entries, excludes CLIENT_B
    testState.user = { user_id: RESTRICTED_USER, user_type: 'internal', roles: [] };
    const clientRestrictedList = await withTenant(() => listReadyScheduleEntries()) as any[];
    const clientRestrictedCount = await withTenant(() => getReadyEntryCount()) as number;
    expect(clientRestrictedList.map((r) => r.entry.schedule_entry_id).sort()).toEqual([entryA, entryA2].sort());
    expect(clientRestrictedCount).toBe(2);
    for (const row of clientRestrictedList) {
      expect(row).not.toHaveProperty('assigned_to');
      expect(row).not.toHaveProperty('project_assigned_to');
    }

    // Owner-restricted user sees ONLY projectA (assigned_to === OWNER_RESTRICTED_USER)
    testState.user = { user_id: OWNER_RESTRICTED_USER, user_type: 'internal', roles: [] };
    const ownerList = await withTenant(() => listReadyScheduleEntries()) as any[];
    const ownerCount = await withTenant(() => getReadyEntryCount()) as number;
    expect(ownerList.map((r) => r.entry.schedule_entry_id)).toEqual([entryA]);
    expect(ownerCount).toBe(1);
    expect(ownerList[0]).not.toHaveProperty('assigned_to');
    expect(ownerList[0]).not.toHaveProperty('project_assigned_to');

    // Unrestricted user sees all three entries
    testState.user = { user_id: UNRESTRICTED_USER, user_type: 'internal', roles: [] };
    const allList = await withTenant(() => listReadyScheduleEntries()) as any[];
    const allCount = await withTenant(() => getReadyEntryCount()) as number;
    expect(allList.map((r) => r.entry.schedule_entry_id)).toEqual(expect.arrayContaining([entryA, entryA2, entryB]));
    expect(allCount).toBe(allList.length);
  });
});

describe('project payment warning record authorization', () => {
  it('enforces project read access and checks permissions before resolving task rows', async () => {
    const projectA = await makeProject(CLIENT_A);
    const projectB = await makeProject(CLIENT_B);
    const phaseA = await makePhase(projectA);
    const phaseB = await makePhase(projectB);
    const taskA = await makeTask(phaseA);
    const taskB = await makeTask(phaseB);

    const cfgA = await makeBillingConfig(projectA, { total_price: 5000 });
    const cfgB = await makeBillingConfig(projectB, { total_price: 5000 });
    const invA = await makeInvoice(CLIENT_A, 'sent');
    const invB = await makeInvoice(CLIENT_B, 'sent');

    await makeScheduleEntry(cfgA, {
      status: 'invoiced',
      frozen_amount: 5000,
      requires_payment_before_work: true,
      invoice_id: invA,
      description: 'Deposit A',
    });
    await makeScheduleEntry(cfgB, {
      status: 'invoiced',
      frozen_amount: 5000,
      requires_payment_before_work: true,
      invoice_id: invB,
      description: 'Deposit B',
    });

    // Hidden project returns identical error as missing project
    const hiddenProjWarn = await withTenant(() => getProjectPaymentWarning(projectB));
    const missingProjWarn = await withTenant(() => getProjectPaymentWarning(randomUUID()));
    expect(actionErrorText(hiddenProjWarn)).toBe('Project not found');
    expect(hiddenProjWarn).toEqual(missingProjWarn);

    // Readable project returns warning with billing details when billing:read is held
    const visibleProjWarn = await withTenant(() => getProjectPaymentWarning(projectA));
    expect(visibleProjWarn).toMatchObject({
      kind: 'payment_outstanding',
      has_billing_details: true,
      invoice_id: invA,
      schedule_description: 'Deposit A',
    });

    // Task on hidden project returns identical error as missing task
    const hiddenTaskWarn = await withTenant(() => getProjectTaskPaymentWarning(taskB));
    const missingTaskWarn = await withTenant(() => getProjectTaskPaymentWarning(randomUUID()));
    expect(actionErrorText(hiddenTaskWarn)).toBe('Project task not found');
    expect(hiddenTaskWarn).toEqual(missingTaskWarn);

    // Readable task returns warning
    const visibleTaskWarn = await withTenant(() => getProjectTaskPaymentWarning(taskA));
    expect(visibleTaskWarn).toMatchObject({
      kind: 'payment_outstanding',
      has_billing_details: true,
      invoice_id: invA,
    });

    // Unauthorized caller (no project:read) on nonexistent task gets permission denied, not task not found
    testState.permissions = new Set(['billing:read']);
    const unauthTaskWarn = await withTenant(() => getProjectTaskPaymentWarning(randomUUID()));
    expect(isActionPermissionError(unauthTaskWarn)).toBe(true);

    // Client user on nonexistent task gets permission denied, not task not found
    testState.user = { user_id: RESTRICTED_USER, user_type: 'client', roles: [] };
    testState.permissions = new Set(['project:read']);
    const clientTaskWarn = await withTenant(() => getProjectTaskPaymentWarning(randomUUID()));
    expect(isActionPermissionError(clientTaskWarn)).toBe(true);
  });
});

describe('additional project-billing callers authorization (invoiceGeneration & billingProfileActions)', () => {
  it('enforces project access on generateProjectInvoice, separate product invoice review & create, and billing profile read/assign', async () => {
    const projectA = await makeProject(CLIENT_A);
    const projectB = await makeProject(CLIENT_B);
    await makeBillingConfig(projectA, { billing_model: 'fixed_price', total_price: 5000, invoice_mode: 'standalone' });
    await makeBillingConfig(projectB, { billing_model: 'fixed_price', total_price: 5000, invoice_mode: 'recurring' });

    const [matA] = await trx()('project_materials').insert({
      tenant: TENANT,
      project_id: projectA,
      client_id: CLIENT_A,
      service_id: PRODUCT_ID,
      quantity: 1,
      rate: 2500,
      currency_code: 'USD',
      billing_destination: 'separate',
      is_billed: false,
    }).returning('project_material_id');
    const [matB] = await trx()('project_materials').insert({
      tenant: TENANT,
      project_id: projectB,
      client_id: CLIENT_B,
      service_id: PRODUCT_ID,
      quantity: 1,
      rate: 2500,
      currency_code: 'USD',
      billing_destination: 'separate',
      is_billed: false,
    }).returning('project_material_id');

    const profileA = await makeBillingProfile(CLIENT_A, 'Profile A');
    const profileB = await makeBillingProfile(CLIENT_B, 'Profile B');
    await trx()('projects').where({ tenant: TENANT, project_id: projectB }).update({ billing_profile_id: profileB });

    // 1. generateProjectInvoice: hidden projectB (even with invoice_mode='recurring') matches missing project error
    const hiddenGen = await withTenant(() => generateProjectInvoice(projectB));
    const missingGen = await withTenant(() => generateProjectInvoice(randomUUID()));
    expect(actionErrorText(hiddenGen)).toBe('Project billing configuration not found');
    expect(hiddenGen).toEqual(missingGen);

    // 2. getSeparateProjectProductInvoiceReview
    await expect(withTenant(() => getSeparateProjectProductInvoiceReview(projectB))).rejects.toThrow('Project not found');
    await expect(withTenant(() => getSeparateProjectProductInvoiceReview(randomUUID()))).rejects.toThrow('Project not found');
    const reviewA = await withTenant(() => getSeparateProjectProductInvoiceReview(projectA)) as { project_id: string; rows: unknown[] };
    expect(reviewA.project_id).toBe(projectA);
    expect(reviewA.rows).toHaveLength(1);

    // 3. createSeparateProjectProductInvoices: hidden projectB refused identically to missing;
    //    AND requires 'update' record access (UPDATE_RESTRICTED_USER can read CLIENT_A but not update it)
    testState.permissions = new Set([...BILLING_STAFF_PERMS, 'project:update']);
    await expect(withTenant(() => createSeparateProjectProductInvoices(projectB, [matB.project_material_id]))).rejects.toThrow('Project not found');
    await expect(withTenant(() => createSeparateProjectProductInvoices(randomUUID(), [matB.project_material_id]))).rejects.toThrow('Project not found');

    testState.user = { user_id: UPDATE_RESTRICTED_USER, user_type: 'internal', roles: [] };
    await expect(withTenant(() => createSeparateProjectProductInvoices(projectA, [matA.project_material_id]))).rejects.toThrow('Project not found');
    expect(await trx()('invoices').where({ tenant: TENANT, client_id: CLIENT_A })).toHaveLength(0);

    // 4. getProjectBillingProfileId: hidden project returns { clientId: null, billingProfileId: null } matching missing
    testState.user = { user_id: RESTRICTED_USER, user_type: 'internal', roles: [] };
    testState.permissions = new Set(BILLING_STAFF_PERMS);
    const hiddenProfile = await withTenant(() => getProjectBillingProfileId(projectB));
    const missingProfile = await withTenant(() => getProjectBillingProfileId(randomUUID()));
    expect(hiddenProfile).toEqual({ clientId: null, billingProfileId: null });
    expect(hiddenProfile).toEqual(missingProfile);

    const visibleProfile = await withTenant(() => getProjectBillingProfileId(projectA));
    expect(visibleProfile).toEqual({ clientId: CLIENT_A, billingProfileId: null });

    // 5. assignProjectBillingProfile: hidden project throws 'Project not found' BOTH when assigning and when clearing to null
    await expect(withTenant(() => assignProjectBillingProfile({ projectId: projectB, billingProfileId: profileB }))).rejects.toThrow('Project not found');
    await expect(withTenant(() => assignProjectBillingProfile({ projectId: projectB, billingProfileId: null }))).rejects.toThrow('Project not found');
    await expect(withTenant(() => assignProjectBillingProfile({ projectId: randomUUID(), billingProfileId: null }))).rejects.toThrow('Project not found');
    expect((await trx()('projects').where({ tenant: TENANT, project_id: projectB }).first()).billing_profile_id).toBe(profileB);

    // Readable project can assign and clear billing profile
    await expect(withTenant(() => assignProjectBillingProfile({ projectId: projectA, billingProfileId: profileA }))).resolves.toEqual({ success: true });
    expect((await trx()('projects').where({ tenant: TENANT, project_id: projectA }).first()).billing_profile_id).toBe(profileA);
    await expect(withTenant(() => assignProjectBillingProfile({ projectId: projectA, billingProfileId: null }))).resolves.toEqual({ success: true });
    expect((await trx()('projects').where({ tenant: TENANT, project_id: projectA }).first()).billing_profile_id).toBeNull();

    // Confirm getProjectBillingOverview still refuses hidden project identically to missing
    const hiddenOverview = await withTenant(() => getProjectBillingOverview(projectB));
    const missingOverview = await withTenant(() => getProjectBillingOverview(randomUUID()));
    expect(actionErrorText(hiddenOverview)).toBe('Project not found');
    expect(hiddenOverview).toEqual(missingOverview);
  });
});
