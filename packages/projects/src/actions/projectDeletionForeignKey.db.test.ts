/** Run with: node scripts/run-workspace-db-tests.mjs ../packages/projects/src/actions/projectDeletionForeignKey.db.test.ts */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';

const actionState = vi.hoisted(() => ({
  trx: null as any,
  tenant: '',
  user: { user_id: '', user_type: 'internal', roles: [] as unknown[] } as Record<string, unknown>,
  redactions: new Map<string, string[]>(),
}));

vi.mock('@alga-psa/db', async () => ({
  ...(await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db')),
  createTenantKnex: vi.fn(async () => ({ knex: actionState.trx })),
  // A nested call opens its savepoint inside the one it was given, like the real helper.
  withTransaction: vi.fn(async (db: Knex.Transaction, callback: (trx: Knex.Transaction) => Promise<unknown>) => (db?.isTransaction ? db : actionState.trx).transaction(callback)),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) => fn(actionState.user, { tenant: actionState.tenant }, ...args),
  withOptionalAuth: (fn: any) => (...args: unknown[]) => fn(actionState.user, { tenant: actionState.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/authorization/projectReadAuthorization', async (original) => ({
  ...await original<typeof import('@alga-psa/authorization/projectReadAuthorization')>(),
  createProjectActionDecider: async (_trx: unknown, _tenant: string, _user: unknown, action = 'read') => async (project: { project_id?: string }) => ({
    allowed: true,
    redactedFields: action === 'update' ? actionState.redactions.get(project.project_id ?? '') ?? [] : [],
  }),
}));
vi.mock('@alga-psa/tags/lib/tagCleanup', () => ({ deleteEntityTags: vi.fn(), deleteEntitiesTags: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn(async () => undefined) }));

import { deletePhase, deleteProject } from './projectActions';
import { createInventoryTestTenant, getInventoryTestDatabaseConnection } from '../../../inventory/src/test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();
let knex: Knex;
let tenant: string;
let userId: string;
let clientId: string;
let statusId: string;

beforeAll(async () => {
  knex = knexLib({ client: 'pg', connection: databaseConnection, pool: { min: 1, max: 4 } });
  tenant = await createInventoryTestTenant(knex);
  actionState.tenant = tenant;
  userId = (await knex('users').where({ tenant }).first()).user_id;
  clientId = (await knex('clients').where({ tenant }).first()).client_id;
  statusId = (await knex('statuses').where({ tenant }).first()).status_id;
});

afterAll(async () => { await knex?.destroy(); });
beforeEach(async () => {
  actionState.trx = await knex.transaction();
  actionState.user = { user_id: userId, user_type: 'internal', roles: [] };
  actionState.redactions.clear();
});
afterEach(async () => {
  await actionState.trx?.rollback();
  actionState.trx = null;
});

async function createDeletionFixture() {
  const projectId = randomUUID();
  const phaseId = randomUUID();
  const taskId = randomUUID();
  const configId = randomUUID();
  const mappingId = randomUUID();
  const overrideId = randomUUID();
  const entryId = randomUUID();
  const threadId = randomUUID();
  const usageId = randomUUID();
  const trx = actionState.trx as Knex.Transaction;

  await trx('projects').insert({ tenant, project_id: projectId, project_name: `FK project ${projectId}`, client_id: clientId, status: statusId, wbs_code: projectId.slice(0, 8), project_number: `FK-${projectId.slice(0, 8)}` });
  await trx('project_phases').insert({ tenant, phase_id: phaseId, project_id: projectId, phase_name: 'FK phase', status: 'open', order_number: 1, wbs_code: `${projectId.slice(0, 8)}.1` });
  await trx('project_tasks').insert({ tenant, task_id: taskId, phase_id: phaseId, task_name: 'FK task', wbs_code: `${projectId.slice(0, 8)}.1.1` });
  await trx('project_status_mappings').insert({ tenant, project_status_mapping_id: mappingId, project_id: projectId, phase_id: phaseId, status_id: statusId, custom_name: 'FK status', display_order: 1, is_standard: false });
  await trx('project_phase_rate_overrides').insert({ tenant, rate_override_id: overrideId, phase_id: phaseId, rate: 2700 });
  await trx('project_billing_configs').insert({ tenant, config_id: configId, project_id: projectId, billing_model: 'fixed_price' });
  await trx('project_billing_schedule_entries').insert({ tenant, schedule_entry_id: entryId, config_id: configId, entry_type: 'milestone', description: 'FK schedule entry', amount: 10000, trigger_type: 'phase', phase_id: phaseId, display_order: 1 });
  await trx('project_billing_cap_usage').insert({ tenant, cap_usage_id: usageId, config_id: configId });
  await trx('comment_threads').insert({ tenant, thread_id: threadId, project_task_id: taskId, root_comment_id: randomUUID(), email_message_id: `fk-message-${threadId}` });

  return { projectId, phaseId, taskId, configId, mappingId, overrideId, entryId, threadId, usageId };
}

async function createCrossProjectScheduleFixture() {
  const ownerProjectId = randomUUID();
  const triggerProjectId = randomUUID();
  const triggerPhaseId = randomUUID();
  const configId = randomUUID();
  const entryId = randomUUID();
  const trx = actionState.trx as Knex.Transaction;

  await trx('projects').insert([
    { tenant, project_id: ownerProjectId, project_name: `Schedule owner ${ownerProjectId}`, client_id: clientId, status: statusId, wbs_code: ownerProjectId.slice(0, 8), project_number: `OWN-${ownerProjectId.slice(0, 8)}` },
    { tenant, project_id: triggerProjectId, project_name: `Schedule trigger ${triggerProjectId}`, client_id: clientId, status: statusId, wbs_code: triggerProjectId.slice(0, 8), project_number: `TRG-${triggerProjectId.slice(0, 8)}` },
  ]);
  await trx('project_billing_configs').insert({ tenant, config_id: configId, project_id: ownerProjectId, billing_model: 'fixed_price' });
  await trx('project_phases').insert({ tenant, phase_id: triggerPhaseId, project_id: triggerProjectId, phase_name: 'Trigger phase', status: 'open', order_number: 1, wbs_code: `${triggerProjectId.slice(0, 8)}.1` });
  await trx('project_billing_schedule_entries').insert({
    tenant,
    schedule_entry_id: entryId,
    config_id: configId,
    entry_type: 'milestone',
    description: 'Cross-project schedule entry',
    amount: 10000,
    trigger_type: 'phase',
    phase_id: triggerPhaseId,
    display_order: 1,
  });

  return { ownerProjectId, triggerProjectId, triggerPhaseId, configId, entryId };
}

const countBy = async (table: string, where: Record<string, string>) =>
  Number((await (actionState.trx as Knex.Transaction)(table).where({ tenant, ...where }).count<{ count: string }>('* as count').first())?.count ?? 0);

describe('project deletion authorization covers active foreign-key effects', () => {
  it.each([
    ['phase', 'project_status_mappings.custom_name', 'mappingId', 'project_status_mappings'],
    ['phase', 'project_phase_rate_overrides.rate', 'overrideId', 'project_phase_rate_overrides'],
    ['phase', 'project_billing_schedule_entries.phase_id', 'entryId', 'project_billing_schedule_entries'],
    ['phase', 'comment_threads.email_message_id', 'threadId', 'comment_threads'],
    ['project', 'project_phase_rate_overrides.*', 'overrideId', 'project_phase_rate_overrides'],
    ['project', 'comment_threads.*', 'threadId', 'comment_threads'],
    ['project', 'project_billing_configs.*', 'configId', 'project_billing_configs'],
    ['project', 'project_billing_schedule_entries.*', 'entryId', 'project_billing_schedule_entries'],
    ['project', 'project_billing_cap_usage.*', 'usageId', 'project_billing_cap_usage'],
  ] as const)('%s denial preserves the affected %s row under a real database constraint', async (action, redactedField, idKey, table) => {
    const fixture = await createDeletionFixture();
    const rowId = fixture[idKey];
    actionState.redactions.set(fixture.projectId, [redactedField]);

    if (action === 'phase') {
      const result = await deletePhase(fixture.phaseId);
      expect(result).toMatchObject({ permissionError: expect.stringContaining('Permission denied') });
    } else {
      const result = await deleteProject(fixture.projectId);
      expect(result.success).toBe(false);
    }

    expect(await countBy(table, { [idKey === 'mappingId' ? 'project_status_mapping_id' : idKey === 'overrideId' ? 'rate_override_id' : idKey === 'entryId' ? 'schedule_entry_id' : idKey === 'threadId' ? 'thread_id' : idKey === 'configId' ? 'config_id' : 'cap_usage_id']: rowId })).toBe(1);
    expect(await countBy('projects', { project_id: fixture.projectId })).toBe(1);
    expect(await countBy('project_phases', { phase_id: fixture.phaseId })).toBe(1);
  });

  it('unrestricted phase deletion performs cascades and preserves the SET NULL schedule row', async () => {
    const fixture = await createDeletionFixture();

    await deletePhase(fixture.phaseId);

    expect(await countBy('project_phases', { phase_id: fixture.phaseId })).toBe(0);
    expect(await countBy('project_status_mappings', { project_status_mapping_id: fixture.mappingId })).toBe(0);
    expect(await countBy('project_phase_rate_overrides', { rate_override_id: fixture.overrideId })).toBe(0);
    expect(await countBy('comment_threads', { thread_id: fixture.threadId })).toBe(0);
    const scheduleEntry = await (actionState.trx as Knex.Transaction)('project_billing_schedule_entries').where({ tenant, schedule_entry_id: fixture.entryId }).first();
    expect(scheduleEntry).toBeDefined();
    expect(scheduleEntry.phase_id).toBeNull();
  });

  it('denies a phase deletion that nulls a schedule entry owned by another project', async () => {
    const fixture = await createCrossProjectScheduleFixture();
    actionState.redactions.set(fixture.ownerProjectId, ['project_billing_schedule_entries.phase_id']);

    const result = await deletePhase(fixture.triggerPhaseId);

    expect(result).toMatchObject({ permissionError: expect.stringContaining('Permission denied') });
    expect(await countBy('project_phases', { phase_id: fixture.triggerPhaseId })).toBe(1);
    const scheduleEntry = await (actionState.trx as Knex.Transaction)('project_billing_schedule_entries')
      .where({ tenant, schedule_entry_id: fixture.entryId })
      .first();
    expect(scheduleEntry).toBeDefined();
    expect(scheduleEntry.phase_id).toBe(fixture.triggerPhaseId);
  });

  it('unrestricted phase deletion still nulls a schedule entry owned by another project', async () => {
    const fixture = await createCrossProjectScheduleFixture();

    await deletePhase(fixture.triggerPhaseId);

    expect(await countBy('project_phases', { phase_id: fixture.triggerPhaseId })).toBe(0);
    const scheduleEntry = await (actionState.trx as Knex.Transaction)('project_billing_schedule_entries')
      .where({ tenant, schedule_entry_id: fixture.entryId })
      .first();
    expect(scheduleEntry).toBeDefined();
    expect(scheduleEntry.phase_id).toBeNull();
  });

  it('unrestricted project deletion removes transitive billing and comment cascade rows', async () => {
    const fixture = await createDeletionFixture();

    const result = await deleteProject(fixture.projectId);
    expect(result.success).toBe(true);

    expect(await countBy('projects', { project_id: fixture.projectId })).toBe(0);
    expect(await countBy('project_phase_rate_overrides', { rate_override_id: fixture.overrideId })).toBe(0);
    expect(await countBy('comment_threads', { thread_id: fixture.threadId })).toBe(0);
    expect(await countBy('project_billing_configs', { config_id: fixture.configId })).toBe(0);
    expect(await countBy('project_billing_schedule_entries', { schedule_entry_id: fixture.entryId })).toBe(0);
    expect(await countBy('project_billing_cap_usage', { cap_usage_id: fixture.usageId })).toBe(0);
  });
});
